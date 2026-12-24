import {
  SITE_TOOL_METHODS,
  type SiteRuntimeConfig,
  ToolGatewayCallRequest,
  ToolGatewayInvokeRequest,
  ToolGatewayResolveRequest,
  ToolGatewaySiteReadinessTargets,
} from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import { z } from "zod";
import { notifyFromApp } from "../../app-notify/service";
import { runAppServerAs } from "../../app-server/run";
import { appSyncOptInReview, setAppSyncOptIn } from "../../app-sync/opt-in";
import { projectWorkspaceModelCatalog } from "../../model-catalog";
import {
  authorizePublishedSiteTools,
  publishedSiteToolAuthority,
} from "../../site-publishing/page-tool-authority";
import {
  enforceSiteRuntimeViewerRate,
  siteNotAvailableForViewer,
  siteRuntimeForwardedResponse,
} from "../../site-publishing/runtime";
import { effectiveSiteAccess, publicSiteViewer } from "../../site-publishing/viewer";
import {
  callWorkspaceToolGateway,
  workspaceToolGatewayDeclarations,
} from "../../workspace-tool-gateway/call";
import { prepareWorkspaceToolGateway } from "../../workspace-tool-gateway/prepare";
import { requireWorkspaceSiteToolAuthorization } from "../../workspace-tool-gateway/authorization";
import { withSiteSecretContext } from "../../workspace-tool-gateway-secrets";
import {
  describeWorkspaceSiteToolReadiness,
  describeWorkspaceSiteToolSetup,
  invokeWorkspaceToolTarget,
  resolveWorkspaceToolTarget,
} from "../../workspace-tool-target";
import { runAppServerRoute } from "../app-server";
import type { SiteReportHandlers } from "./host";
import {
  type RuntimeRequest,
  parseJson,
  publishedViewer,
  runSiteData,
  unsupported,
} from "./requests";
import type { SiteSessionOperations } from "./session-operations";
import type { SiteStorageOperations } from "./storage-operations";
import type { SiteViewerAccess } from "./viewer-access";

const SiteSyncOptInToolRequest = z
  .object({
    syncId: z.string().uuid(),
    optedIn: z.boolean().optional(),
    account: z.string().min(1).max(256).optional(),
  })
  .strict();

/** State and helpers that several of the route groups below share. */
export function createSiteOperationHandlers(
  deps: ApiRouteDeps,
  access: SiteViewerAccess,
  reports: SiteReportHandlers,
  storage: SiteStorageOperations,
  sessionOperations: SiteSessionOperations,
) {
  const { dispatch, viewing, agentViewing, siteViewerModels, viewerCapabilities } = access;
  const { report } = reports;
  const { siteSql, siteData } = storage;
  const { sessions } = sessionOperations;
  /** Page tools use the signed-in member, not the Site's assistant or owner. */
  const tools = async (request: RuntimeRequest, method: string): Promise<Response> => {
    if (!(SITE_TOOL_METHODS as readonly string[]).includes(method)) throw unsupported();
    await viewing(request);
    const authorization = await authorizePublishedSiteTools(deps, request.domain, request.fields);
    const authority = publishedSiteToolAuthority(authorization);
    // Host-selected association overwrites any page-supplied Site context.
    const site = {
      siteArtifactId: authority.origin.siteId,
      siteVersionId: authority.origin.versionId,
    };
    const authorizeSite: typeof requireWorkspaceSiteToolAuthorization = (db, grant, context) =>
      requireWorkspaceSiteToolAuthorization(db, grant, context, authority.readVersion);
    const options = { signal: request.context.req.raw.signal };
    let result: unknown;
    if (method === "resolve") {
      result = await resolveWorkspaceToolTarget(
        deps,
        authorization,
        { ...parseJson(request.body, ToolGatewayResolveRequest), ...site },
        options,
      );
    } else if (method === "readiness") {
      result = await describeWorkspaceSiteToolReadiness(
        deps,
        authorization,
        { ...parseJson(request.body, ToolGatewaySiteReadinessTargets), ...site },
        options,
      );
    } else if (method === "setup") {
      // The host's connect card; the page sends no body worth reading.
      result = await describeWorkspaceSiteToolSetup(deps, authorization, site, options);
    } else if (method === "sync-review" || method === "sync-opt-in") {
      // Only the host's own page reaches tool methods: it shows the platform's
      // confirmation and posts the opt-in after the viewer confirms.
      const input = parseJson(request.body, SiteSyncOptInToolRequest);
      result = await runSiteData(() =>
        method === "sync-review"
          ? appSyncOptInReview(deps, authorization.grant, site.siteArtifactId, input.syncId)
          : setAppSyncOptIn(
              deps,
              authorization.grant,
              site.siteArtifactId,
              input.syncId,
              input.optedIn !== false,
              {},
              input.account ? { account: input.account } : {},
            ),
      );
    } else if (method === "invoke") {
      result = await withSiteSecretContext(
        { siteId: site.siteArtifactId, siteVersion: site.siteVersionId },
        () =>
          invokeWorkspaceToolTarget(
            deps,
            authorization,
            { ...parseJson(request.body, ToolGatewayInvokeRequest), ...site },
            options,
          ),
      );
    } else {
      const call =
        method === "call" ? { ...parseJson(request.body, ToolGatewayCallRequest), ...site } : null;
      // Reject undeclared identities before any connector is prepared.
      if (call)
        await authorizeSite(deps.db, authorization.grant, { ...site, identity: call.identity });
      // A server that is down is left out of a listing; a call keeps only its
      // own server required.
      const prepared = await prepareWorkspaceToolGateway(
        deps,
        authorization,
        call ? { ...options, callServerId: call.identity.serverId } : { ...options, listing: true },
      );
      try {
        result = call
          ? await callWorkspaceToolGateway(
              prepared,
              authorization.grant,
              call,
              deps.db,
              undefined,
              deps.observability,
              authorizeSite,
              async () => authority.origin,
            )
          : method === "declarations"
            ? workspaceToolGatewayDeclarations(prepared)
            : prepared.toolGatewayCatalog;
        if (!call) await authority.reauthorize();
      } finally {
        await prepared.close();
      }
    }
    return Response.json(result, { headers: { "cache-control": "no-store" } });
  };

  const operation = async (request: RuntimeRequest, id: string): Promise<Response> => {
    const { host, viewer, limits, profileKind } = await viewing(request);
    const { context } = request;
    switch (id) {
      case "config.client":
        return siteRuntimeForwardedResponse(
          await dispatch(new Request(new URL("/v1/config/client", request.url.origin))),
        );
      case "workspace.get":
        // The Site's own view of "its workspace": no tenant data.
        return context.json({ id: host.scope.workspaceId, name: host.site.title });
      case "site.config": {
        const capabilities = await viewerCapabilities(host, viewer, limits);
        const config: SiteRuntimeConfig = {
          siteId: host.site.id,
          title: host.site.title,
          hostname: host.hostname,
          versionId: host.versionId,
          access: effectiveSiteAccess(host.publication.access, deps.settings),
          viewer: publicSiteViewer(viewer),
          capabilities,
          agent: {
            enabled: capabilities.agent,
            model: host.publication.agent.model,
          },
          siteData: true,
          noindex: host.publication.noindex || deps.settings.sitesForceNoindex,
          abuseEmail: deps.settings.sitesAbuseEmail ?? `abuse@${request.domain}`,
        };
        return context.json(config);
      }
      case "models.list": {
        const assistant = await agentViewing(host, viewer, limits);
        // No assistant for this viewer here: no models to choose from.
        if (assistant.unavailable) return context.json({ models: [], defaultModel: null });
        const models = await siteViewerModels(host, assistant.viewer, assistant.limits);
        // The in-Site SDK reads this as the workspace model catalog, so each
        // row carries the same definition, readiness and availability as
        // GET /v1/workspaces/:id/model-catalog, limited to this viewer.
        return context.json({
          models: projectWorkspaceModelCatalog(models.selections).models,
          defaultModel: models.default,
        });
      }
      case "site.report":
        return await report(request);
      case "data.read":
      case "data.write":
      case "data.put":
      case "data.patch":
      case "data.delete":
        return await siteData(request, host, viewer, limits.guestWritesPerMinute);
      case "sql.run":
        return await siteSql(request, host, viewer, limits.guestWritesPerMinute, profileKind);
      case "server.fetch":
        // The app's server code, told who is asking; it runs as the app. A
        // guest's runs also count against the guest write limit, per visitor
        // and per client address, like their data writes.
        if (viewer.kind === "guest")
          await enforceSiteRuntimeViewerRate(
            deps,
            host,
            viewer,
            request.fields,
            "guest_writes",
            limits.guestWritesPerMinute,
          );
        return context.json(
          await runAppServerRoute(() =>
            runAppServerAs(
              deps,
              publishedViewer(host, viewer),
              host.site.id,
              parseJson(request.body, z.unknown()),
              {
                frameSiteId: host.site.id,
                viewer: {
                  id: viewer.principal,
                  email: viewer.kind === "guest" ? null : viewer.email,
                  name: viewer.kind === "guest" ? null : viewer.name,
                  kind: viewer.kind,
                },
              },
            ),
          ),
        );
      case "site.notify":
        // Members only: notifyFromApp refuses guests and invited viewers.
        return context.json(
          await runSiteData(() =>
            notifyFromApp(
              deps,
              publishedViewer(host, viewer),
              host.site.id,
              parseJson(request.body, z.unknown()),
              { frameSiteId: host.site.id },
            ),
          ),
        );
      default:
        if (id.startsWith("sessions.")) {
          const assistant = await agentViewing(host, viewer, limits);
          if (assistant.unavailable)
            throw siteNotAvailableForViewer(
              "agent",
              "This app's assistant is not available to you",
              { reason: "sessions_permission_required" },
            );
          return await sessions(request, id, host, assistant.viewer, assistant.limits);
        }
        throw unsupported();
    }
  };

  return { tools, operation };
}
