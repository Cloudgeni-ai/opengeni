import {
  BrowserObservation,
  BrowserOpenTargetRequest,
  type BrowserTarget,
  BrowserTargetListResponse,
} from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import type { BrowserControlClient } from "@opengeni/runtime/sandbox";
import type { Hono } from "hono";
import { withBrowserClosingNotice } from "../../sandbox/agent-update";
import type { ActiveBrowserControllers } from "./active-controllers";
import { agentBrowserClosingNotice } from "./errors";
import type { BrowserPlacements } from "./placements";
import {
  agentObservationNotices,
  parseEmptyJsonBody,
  parseJsonBody,
  requireOpaqueParam,
} from "./requests";

export function registerBrowserTargetRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  placements: BrowserPlacements,
  controllers: ActiveBrowserControllers,
): void {
  const { browserRoutePreamble } = placements;
  const { withActiveBrowserController } = controllers;
  app.get(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/targets",
    async (context) => {
      const { workspaceId, grant, browserSessionId } = await browserRoutePreamble(
        context,
        "sessions:read",
      );
      const result = await withActiveBrowserController(
        context,
        grant,
        workspaceId,
        browserSessionId,
        "session.read",
        "browser.read",
        async ({ sessionClient, binding }) =>
          BrowserTargetListResponse.parse({
            browserSessionId,
            controllerGeneration: binding.controllerGeneration,
            targets: await sessionClient.listTargets(),
          }),
      );
      return context.json(result);
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/targets",
    async (context) => {
      const { workspaceId, grant, browserSessionId } = await browserRoutePreamble(
        context,
        "sessions:control",
      );
      const request = await parseJsonBody(context, BrowserOpenTargetRequest);
      const result = await withActiveBrowserController(
        context,
        grant,
        workspaceId,
        browserSessionId,
        "session.control",
        "browser.control",
        async ({ sessionClient }) =>
          BrowserObservation.parse(await sessionClient.openTarget(request.url)),
      );
      return context.json(result, 201);
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/targets/open-with-inventory",
    async (context) => {
      const { workspaceId, grant, browserSessionId } = await browserRoutePreamble(
        context,
        "sessions:control",
      );
      const request = await parseJsonBody(context, BrowserOpenTargetRequest);
      const result = await withActiveBrowserController(
        context,
        grant,
        workspaceId,
        browserSessionId,
        "session.control",
        "browser.control",
        async ({ sessionClient }) =>
          BrowserTargetListResponse.parse(await sessionClient.openTargetWithInventory(request.url)),
      );
      return context.json(result, 201);
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/targets/:targetId/select",
    async (context) => {
      const { workspaceId, grant, browserSessionId } = await browserRoutePreamble(
        context,
        "sessions:control",
      );
      await parseEmptyJsonBody(context);
      const targetId = requireOpaqueParam(context, "targetId");
      const result = await withActiveBrowserController(
        context,
        grant,
        workspaceId,
        browserSessionId,
        "session.control",
        "browser.control",
        async ({ sessionClient, record }) => {
          const [observation, notice] = await Promise.all([
            sessionClient.selectTarget(targetId, agentObservationNotices(grant)),
            agentBrowserClosingNotice(deps.db, grant, workspaceId, record),
          ]);
          return withBrowserClosingNotice(BrowserObservation.parse(observation), notice);
        },
      );
      return context.json(result);
    },
  );

  app.delete(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/targets/:targetId",
    async (context) => {
      const { workspaceId, grant, browserSessionId } = await browserRoutePreamble(
        context,
        "sessions:control",
      );
      const targetId = requireOpaqueParam(context, "targetId");
      const result = await withActiveBrowserController(
        context,
        grant,
        workspaceId,
        browserSessionId,
        "session.control",
        "browser.control",
        async ({ sessionClient, binding }) =>
          BrowserTargetListResponse.parse({
            browserSessionId,
            controllerGeneration: binding.controllerGeneration,
            targets: await sessionClient.closeTarget(targetId),
          }),
      );
      return context.json(result);
    },
  );
}

/** Attach the controller's launch view to a create that activated exactly that
 * launch in this request. Replays, failures and other bindings get nothing, so
 * a caller then reads the targets and observes as before. */
export function withInitialView<
  T extends {
    session: { id: string; lifecycle: string; controller: { controllerGeneration: string } | null };
    operation: { state: string; replayed: boolean };
  },
>(
  response: T,
  launched: Awaited<ReturnType<BrowserControlClient["createSession"]>> | null,
):
  | T
  | (T & {
      initialView: { targets: BrowserTarget[]; observation: BrowserObservation; notice?: string };
    }) {
  if (
    !launched?.targets ||
    !launched.observation ||
    response.operation.state !== "completed" ||
    response.operation.replayed ||
    response.session.lifecycle !== "active" ||
    response.session.id !== launched.browserSessionId ||
    response.session.controller?.controllerGeneration !== launched.controllerGeneration
  ) {
    return response;
  }
  return {
    ...response,
    initialView: {
      targets: launched.targets,
      observation: launched.observation,
      ...(launched.notice ? { notice: launched.notice } : {}),
    },
  };
}
