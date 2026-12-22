import {
  type ApiRouteDeps,
  type WorkspaceModelSelection,
  admissibleWorkspaceModel,
  hasPermission,
  resolveWorkspaceModelSelection,
} from "@opengeni/core";
import { getPublishedSiteVersion, getSiteWorkspaceMemberPermissions } from "@opengeni/db";
import type { Hono } from "hono";
import { markLocalInternalDispatch } from "../../http/local-browser-boundary";
import {
  loadSiteModelSelectionInput,
  resolveSiteOutsideModel,
  siteCreditModelSelections,
  siteOutsideModelUnfundedReason,
} from "../../site-publishing/agent-model";
import { sitePlatformBrakeEngaged } from "../../site-publishing/platform-usage";
import {
  type SiteRuntimeHost,
  enforceSiteRuntimeViewerRate,
  requireServedSiteRuntimeHost,
  resolveSiteAgentViewer,
  resolveSiteRuntimeViewer,
  siteNotAvailableForViewer,
  siteRuntimeLimitProfile,
  siteViewerCapabilities,
} from "../../site-publishing/runtime";
import type { SiteRuntimeViewer } from "../../site-publishing/viewer";
import type { RuntimeRequest } from "./requests";

/** State and helpers that several of the route groups below share. */
export function createSiteViewerAccess(app: Hono, deps: ApiRouteDeps) {
  const dispatch = async (request: Request): Promise<Response> =>
    await app.fetch(markLocalInternalDispatch(request));

  /** A viewer whose access is checked, with per-visitor request limits applied. */
  const viewing = async (request: RuntimeRequest) => {
    const host = await requireServedSiteRuntimeHost(deps, request.domain, request.fields.host);
    const viewer = await resolveSiteRuntimeViewer(deps, host, request.fields);
    const { limits, kind: profileKind } = await siteRuntimeLimitProfile(deps, host, viewer);
    await enforceSiteRuntimeViewerRate(
      deps,
      host,
      viewer,
      request.fields,
      "requests",
      limits.requestsPerMinutePerVisitor,
    );
    return { host, viewer, limits, profileKind };
  };

  /**
   * The viewer the Site's assistant serves and their limits: a workspace
   * member without `sessions:create` uses it as an outside visitor
   * (resolveSiteAgentViewer), under the Site's limits for that visitor.
   */
  const agentViewing = async (
    host: SiteRuntimeHost,
    viewer: SiteRuntimeViewer,
    limits: Awaited<ReturnType<typeof siteRuntimeLimitProfile>>["limits"],
  ) => {
    const assistant = await resolveSiteAgentViewer(deps, host, viewer);
    if (assistant.viewer.kind === viewer.kind) return { ...assistant, limits };
    const outside = await siteRuntimeLimitProfile(deps, host, assistant.viewer);
    return { ...assistant, limits: outside.limits };
  };

  /**
   * The models a viewer's conversations may use. Members: the Site agent's
   * model and the allowed models, subscriptions included. Everyone else
   * never uses a subscription-billed model: a subscription agent model is
   * replaced by the workspace's default credit-billed model, and
   * `unavailable` when there is none (agent-model.ts).
   */
  const siteViewerModels = async (
    host: SiteRuntimeHost,
    viewer: SiteRuntimeViewer,
    limits: { agentModels: string[] | null },
  ): Promise<{
    allowed: string[];
    /** The allowed models' catalog selections, in `allowed` order. */
    selections: WorkspaceModelSelection[];
    default: string | null;
    unavailable: boolean;
  }> => {
    const agentModel = host.publication.agent.model;
    const named = (models: (string | null | undefined)[]) => [
      ...new Set(
        models.filter((model): model is string => typeof model === "string" && model.length > 0),
      ),
    ];
    if (viewer.kind === "member") {
      if (!viewer.subjectId)
        throw siteNotAvailableForViewer("agent_model", "Sign in to use your workspace's models");
      const selections = resolveWorkspaceModelSelection(
        await loadSiteModelSelectionInput(deps, {
          ...host.scope,
          subjectId: viewer.subjectId,
        }),
      );
      const admissible = selections.filter((selection) =>
        admissibleWorkspaceModel([selection], selection.model.id),
      );
      return {
        allowed: admissible.map((selection) => selection.model.id),
        selections: admissible,
        default: agentModel,
        unavailable: false,
      };
    }
    const choice = await resolveSiteOutsideModel(deps, host.scope, {
      siteId: host.site.id,
      agentModel,
    });
    const creditSelections = new Map(
      (await siteCreditModelSelections(deps, host.scope, host.site.id)).map((selection) => [
        selection.model.id,
        selection,
      ]),
    );
    const credited = (models: string[]) => models.filter((model) => creditSelections.has(model));
    const selectionsOf = (models: string[]) =>
      models.flatMap((model) => {
        const selection = creditSelections.get(model);
        return selection ? [selection] : [];
      });
    if (choice.kind === "unavailable") {
      const allowed = credited(named(limits.agentModels ?? []));
      return { allowed, selections: selectionsOf(allowed), default: null, unavailable: true };
    }
    const model = choice.model;
    const allowed = credited(named([model, ...(limits.agentModels ?? [])]));
    return { allowed, selections: selectionsOf(allowed), default: model, unavailable: false };
  };

  /**
   * What this viewer can use, from the same checks the routes enforce: the
   * agent also needs the platform brake open for people outside the
   * workspace who are not invited, and a credit-billed model the workspace
   * can pay for, for anyone outside the workspace. Page tools are
   * independent of the assistant.
   */
  const viewerCapabilities = async (
    host: SiteRuntimeHost,
    viewer: SiteRuntimeViewer,
    limits: Parameters<typeof siteViewerCapabilities>[3],
  ) => {
    const base = siteViewerCapabilities(deps, host, viewer, limits);
    // The assistant answers the viewer it serves (a member without
    // sessions:create as an outside visitor), under that viewer's limits.
    const assistant = await agentViewing(host, viewer, limits);
    const agentViewer = assistant.viewer;
    let agent =
      !assistant.unavailable &&
      siteViewerCapabilities(deps, host, agentViewer, assistant.limits).agent;
    if (agent && (agentViewer.kind === "guest" || agentViewer.kind === "user"))
      agent = !(await sitePlatformBrakeEngaged(deps).catch(() => false));
    if (agent && agentViewer.kind !== "member") {
      const choice = await resolveSiteOutsideModel(deps, host.scope, {
        siteId: host.site.id,
        agentModel: host.publication.agent.model,
      }).catch(() => null);
      agent = choice !== null && choice.kind !== "unavailable";
      // A model the workspace can't pay for (no credits, or its allowance
      // used up) would only refuse: report the assistant unavailable rather
      // than offer it. Other refusals, such as a static monthly cap, and a
      // failed check leave it offered; the turn's own admission decides.
      if (agent && choice && choice.kind !== "unavailable")
        agent = await siteOutsideModelUnfundedReason(deps, host.scope, choice.model).then(
          (reason) => reason === null,
          () => true,
        );
    }
    const version = host.site.currentVersionId
      ? await getPublishedSiteVersion(deps.db, host.scope, host.site.id, host.site.currentVersionId)
      : null;
    const workspaceTools =
      base.workspaceTools &&
      (version?.requestedTools.length ?? 0) > 0 &&
      viewer.subjectId !== null &&
      viewer.subjectId !== undefined &&
      hasPermission(
        (await getSiteWorkspaceMemberPermissions(deps.db, host.scope, viewer.subjectId)) ?? [],
        "workspace:read",
      );
    return { ...base, agent, workspaceTools };
  };

  return { dispatch, viewing, agentViewing, siteViewerModels, viewerCapabilities };
}

export type SiteViewerAccess = ReturnType<typeof createSiteViewerAccess>;
