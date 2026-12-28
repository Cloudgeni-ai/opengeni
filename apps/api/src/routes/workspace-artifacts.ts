import { createHash } from "node:crypto";
import {
  AppBadgesResponse,
  CreateWorkspaceArtifactRequest,
  DuplicateWorkspaceArtifactRequest,
  PublishWorkspaceArtifactVersionRequest,
  RollbackWorkspaceArtifactRequest,
  SetWorkspaceArtifactStatusRequest,
  SiteOpenedResponse,
  SiteProjectResponse,
  SiteSidebarStateResponse,
  UpdateSiteProjectRequest,
  UpdateSiteSidebarStateRequest,
  UpdateWorkspaceArtifactAvatarRequest,
  UpdateWorkspaceArtifactAvatarResponse,
  UpdateWorkspaceArtifactVisibilityRequest,
  UpdateWorkspaceArtifactVisibilityResponse,
  WORKSPACE_ARTIFACT_TITLE_MAX_CHARS,
  WorkspaceArtifactContentResponse,
  WorkspaceArtifactCurrentResponse,
  WorkspaceArtifactDetailResponse,
  WorkspaceArtifactListQuery,
  WorkspaceArtifactListResponse,
  WorkspaceArtifactMutationResponse,
  normalizeWorkspaceArtifactSlug,
  injectSiteAssetBase,
  siteAssetApiBase,
  type SiteAssetManifest,
  type AccessGrant,
} from "@opengeni/contracts";
import {
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requireSessionAuthorization,
  requireSessionAuthorizations,
  resolveNewSiteAudience,
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
  currentSiteSessionOrigin,
  outsideAgentReach,
  siteViewerForGrant,
  type ApiRouteDeps,
} from "@opengeni/core";
import {
  createWorkspaceArtifact,
  duplicateWorkspaceArtifact,
  getWorkspaceArtifact,
  getWorkspaceArtifactContentRef,
  getWorkspaceArtifactCurrent,
  isAppPinned,
  listWorkspaceArtifacts,
  ChannelNotFoundError,
  ChannelAudienceMismatchError,
  listSiteProjectConversationIds,
  listAppBadges,
  moveSiteToProject,
  recordSiteOpened,
  setSiteSidebarState,
  SITE_PROJECT_MOVE_LIMIT,
  nestedPostgresSqlState,
  publishWorkspaceArtifactVersion,
  rollbackWorkspaceArtifact,
  setWorkspaceArtifactStatus,
  updateWorkspaceArtifactAvatar,
  WorkspaceArtifactConflictError,
  WorkspaceArtifactNotFoundError,
  WorkspaceArtifactOperationError,
  WorkspaceArtifactOwnerRequiredError,
} from "@opengeni/db";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { retryWhileMissing } from "@opengeni/storage";
import { readWorkspaceArtifactContent } from "../workspace-artifact-content";
import { changeSiteAudience } from "../site-audience-change";
import { userContentDispositionHeaders } from "../http/user-content";
import {
  afterSiteArtifactMutation,
  requireSiteVersionPublishOpen,
} from "../site-publishing/service";
import {
  projectWorkspaceArtifactDetailProvenance,
  projectWorkspaceArtifactMutationProvenance,
  redactWorkspaceArtifactListProvenance,
  redactWorkspaceArtifactProvenance,
} from "../workspace-artifact-provenance";

import {
  prepareWorkspaceArtifactPublication,
  prepareWorkspaceArtifactUpload,
  workspaceArtifactDownloads,
  readArtifactObject,
} from "../site-uploads";
import { parseRequestBody, parseRequestQuery } from "../http/request-body";

const ArtifactId = z.string().uuid();

async function body<S extends z.ZodType>(context: Context, schema: S): Promise<z.infer<S>> {
  const parsed = parseRequestBody(schema, await context.req.json().catch(() => null), {
    status: 422,
    message: "Invalid artifact request",
  });
  return parsed;
}

function parseVersionId(value: string | undefined): string | undefined {
  if (value !== undefined && !ArtifactId.safeParse(value).success) {
    throw new HTTPException(422, { message: "Invalid artifact version id" });
  }
  return value;
}

function artifactId(context: Context): string {
  const parsed = ArtifactId.safeParse(context.req.param("artifactId"));
  if (!parsed.success) throw new HTTPException(422, { message: "Invalid artifact id" });
  return parsed.data;
}

export function workspaceArtifactErrorResponse(context: Context, error: unknown): Response {
  if (error instanceof WorkspaceArtifactNotFoundError) {
    return context.json({ code: "WORKSPACE_ARTIFACT_NOT_FOUND", message: error.message }, 404);
  }
  if (error instanceof WorkspaceArtifactConflictError) {
    return context.json(
      {
        code: "WORKSPACE_ARTIFACT_CONFLICT",
        message: error.message,
        currentVersionId: error.currentVersionId,
      },
      409,
    );
  }
  if (error instanceof WorkspaceArtifactOwnerRequiredError) {
    return context.json({ code: "WORKSPACE_ARTIFACT_OWNER_REQUIRED", message: error.message }, 403);
  }
  if (error instanceof WorkspaceArtifactOperationError) {
    return context.json(
      { code: "INVALID_WORKSPACE_ARTIFACT_OPERATION", message: error.message },
      422,
    );
  }
  if (nestedPostgresSqlState(error) === "23505") {
    return context.json(
      {
        code: "WORKSPACE_ARTIFACT_CONFLICT",
        message: "Artifact slug or operation already exists",
      },
      409,
    );
  }
  throw error;
}

/**
 * Where the console frame loads a multi-file version's files: the API's
 * public asset route (it needs no Sites domain). Null for a single-file app.
 * The API's public address, else the address this request reached it on.
 */
export function siteVersionAssetBaseUrl(
  publicBaseUrl: string | undefined,
  requestUrl: string,
  workspaceId: string,
  ref: { version: { id: string }; assetManifest: SiteAssetManifest | null },
): string | null {
  if (!ref.assetManifest) return null;
  return siteAssetApiBase(
    publicBaseUrl ?? new URL(requestUrl).origin,
    workspaceId,
    ref.version.id,
    ref.assetManifest.token,
  );
}

function prepareContent(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  input: Parameters<typeof prepareWorkspaceArtifactPublication>[2],
) {
  if (!deps.objectStorage)
    throw new HTTPException(503, {
      message: "Object storage is not configured",
    });
  return prepareWorkspaceArtifactPublication(deps, grant, input);
}

function provenance(subjectId: string, idempotencyKey: string) {
  return {
    operationKey: `subject:${createHash("sha256").update(`${subjectId}:${idempotencyKey}`).digest("hex")}`,
    actorSubjectId: subjectId,
    sourceSessionId: null,
    sourceTurnId: null,
    sourceAttemptId: null,
    sourceExecutionGeneration: null,
    sourceToolName: null,
  };
}

/** "Board (copy)", kept within the title limit. */
function copyTitle(title: string): string {
  const suffix = " (copy)";
  return `${title.slice(0, WORKSPACE_ARTIFACT_TITLE_MAX_CHARS - suffix.length).trimEnd()}${suffix}`;
}

async function canReadProvenanceSession(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
): Promise<boolean> {
  try {
    await requireSessionAuthorization(deps, grant, {
      sessionId,
      operation: "session.read",
      surface: "http",
    });
    return true;
  } catch (error) {
    if (error instanceof SessionAuthorizationDeniedError) return false;
    if (error instanceof SessionAuthorizationUnavailableError) {
      throw new HTTPException(503, {
        message: "Session authorization is unavailable",
      });
    }
    throw error;
  }
}

async function mutationResponse(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  response: WorkspaceArtifactMutationResponse,
): Promise<WorkspaceArtifactMutationResponse> {
  return WorkspaceArtifactMutationResponse.parse(
    await projectWorkspaceArtifactMutationProvenance(response, (sessionId) =>
      canReadProvenanceSession(deps, grant, sessionId),
    ),
  );
}

export function registerWorkspaceArtifactRoutes(app: Hono, deps: ApiRouteDeps): void {
  // `published-artifacts` deliberately avoids the existing `/artifacts/:id`
  // retained-output API. The product route remains simply `/artifacts`.
  const base = "/v1/workspaces/:workspaceId/published-artifacts";
  // A published Site follows its Site: a new version, rollback, archive or
  // restore advances its host map (after commit, never blocking the change),
  // through the same hook the agent artifact tools run. Recorded before the
  // response so the next host lookup sees the change; publish and rollback
  // scan the version that became current.
  const publishedSiteChanged = async <T extends WorkspaceArtifactMutationResponse>(
    result: T,
    scan = false,
  ): Promise<T> => await afterSiteArtifactMutation(deps, result, { scan });

  app.post(`${base}/uploads`, async (context) => {
    const grant = await requireAccessGrant(
      context,
      deps,
      context.req.param("workspaceId"),
      "artifacts:publish",
    );
    return context.json(await prepareWorkspaceArtifactUpload(deps, grant));
  });

  // The signed-in person's app sidebar badges: what each app's badge rules
  // count among records they can read, whether someone else changed it since
  // they opened it, and their own mute. Personal, so it needs only read
  // access; an app page cannot read it, and anyone but a person has none.
  // Connected outside agents have no sidebar, so they get none either.
  app.get("/v1/workspaces/:workspaceId/app-badges", async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:read");
    if (currentSiteSessionOrigin())
      throw new HTTPException(403, { message: "An app page cannot read sidebar badges" });
    if (outsideAgentReach(grant)) return context.json(AppBadgesResponse.parse({ badges: [] }));
    const viewer = await siteViewerForGrant(deps.db, grant);
    if (!viewer.privateSubject) return context.json(AppBadgesResponse.parse({ badges: [] }));
    return context.json(
      AppBadgesResponse.parse({
        badges: await listAppBadges(deps.db, {
          workspaceId,
          subjectId: viewer.privateSubject,
        }),
      }),
    );
  });

  app.get(`${base}/:artifactId/downloads`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:read");
    if (!deps.objectStorage)
      throw new HTTPException(503, {
        message: "Object storage is not configured",
      });
    try {
      const ref = await getWorkspaceArtifactContentRef(
        deps.db,
        workspaceId,
        await siteViewerForGrant(deps.db, grant),
        artifactId(context),
        parseVersionId(context.req.query("versionId")),
      );
      return context.json(await workspaceArtifactDownloads(deps.objectStorage, ref, "public"));
    } catch (error) {
      return workspaceArtifactErrorResponse(context, error);
    }
  });

  // Opening a Site lists it in this person's sidebar; it is not activity and
  // never moves the row. It is personal, needs only read access, and a Site
  // page cannot record it.
  app.post(`${base}/:artifactId/opened`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:read");
    if (currentSiteSessionOrigin())
      throw new HTTPException(403, { message: "An app page cannot record opening an app" });
    const siteId = artifactId(context);
    const viewer = await siteViewerForGrant(deps.db, grant);
    if (!viewer.subjectId)
      throw new HTTPException(403, { message: "A signed-in person is required" });
    try {
      return context.json(
        SiteOpenedResponse.parse(
          await recordSiteOpened(deps.db, {
            workspaceId,
            subjectId: viewer.subjectId,
            viewer,
            siteId,
          }),
        ),
      );
    } catch (error) {
      return workspaceArtifactErrorResponse(context, error);
    }
  });

  // Pin or archive a Site row in this person's own sidebar. Personal like a
  // session pin, so it needs only read access; archive hides the row for them
  // and never changes the Site's publication or audience.
  app.put(`${base}/:artifactId/sidebar`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:read");
    if (currentSiteSessionOrigin())
      throw new HTTPException(403, { message: "An app page cannot change the sidebar" });
    const siteId = artifactId(context);
    const change = await body(context, UpdateSiteSidebarStateRequest);
    const viewer = await siteViewerForGrant(deps.db, grant);
    if (!viewer.subjectId)
      throw new HTTPException(403, { message: "A signed-in person is required" });
    try {
      return context.json(
        SiteSidebarStateResponse.parse(
          await setSiteSidebarState(deps.db, {
            workspaceId,
            subjectId: viewer.subjectId,
            viewer,
            siteId,
            ...change,
          }),
        ),
      );
    } catch (error) {
      return workspaceArtifactErrorResponse(context, error);
    }
  });

  // Move a Site's row to another project (or Default), like moving a chat.
  // Projects are shared, so this needs sessions:control as a chat move does,
  // plus control of every conversation that moves with the row. The Site stays
  // as it is: publication, audience and Artifacts never change.
  app.put(`${base}/:artifactId/channel`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "sessions:control");
    if (currentSiteSessionOrigin())
      throw new HTTPException(403, { message: "An app page cannot change the sidebar" });
    const siteId = artifactId(context);
    const change = await body(context, UpdateSiteProjectRequest);
    const viewer = await siteViewerForGrant(deps.db, grant);
    if (!viewer.subjectId)
      throw new HTTPException(403, { message: "A signed-in person is required" });
    const sessionIds = await listSiteProjectConversationIds(deps.db, {
      workspaceId,
      subjectId: viewer.subjectId,
      siteId,
      channelId: change.fromChannelId,
    });
    if (sessionIds.length > SITE_PROJECT_MOVE_LIMIT)
      throw new HTTPException(422, { message: "This app has too many conversations to move" });
    if (sessionIds.length > 0) {
      const decisions = await requireSessionAuthorizations(deps, grant, {
        sessionIds,
        operation: "session.control",
        surface: "http",
      });
      for (const decision of decisions) {
        if (decision.status === "fulfilled") continue;
        if (decision.reason instanceof SessionAuthorizationDeniedError)
          throw new HTTPException(403, {
            message: "You can't move every conversation of this app",
          });
        throw decision.reason;
      }
    }
    try {
      const moved = await moveSiteToProject(deps.db, {
        workspaceId,
        subjectId: viewer.subjectId,
        siteId,
        fromChannelId: change.fromChannelId,
        channelId: change.channelId,
        sessionIds,
      });
      return context.json(
        SiteProjectResponse.parse({ siteId, channelId: change.channelId, ...moved }),
      );
    } catch (error) {
      if (error instanceof ChannelNotFoundError || error instanceof ChannelAudienceMismatchError)
        throw new HTTPException(422, { message: error.message });
      return workspaceArtifactErrorResponse(context, error);
    }
  });

  app.get(base, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:read");
    const query = parseRequestQuery(
      WorkspaceArtifactListQuery,
      {
        limit: context.req.query("limit"),
        cursor: context.req.query("cursor"),
        status: context.req.query("status"),
        sourceSessionId: context.req.query("sourceSessionId"),
      },
      { status: 422, message: "Invalid artifact list query" },
    );
    if (
      query.sourceSessionId &&
      !(await canReadProvenanceSession(deps, grant, query.sourceSessionId))
    ) {
      throw new HTTPException(404, { message: "Session not found" });
    }
    try {
      return context.json(
        WorkspaceArtifactListResponse.parse(
          redactWorkspaceArtifactListProvenance(
            await listWorkspaceArtifacts(
              deps.db,
              workspaceId,
              await siteViewerForGrant(deps.db, grant),
              {
                limit: query.limit,
                ...(query.cursor ? { cursor: query.cursor } : {}),
                ...(query.status ? { status: query.status } : {}),
                ...(query.sourceSessionId ? { sourceSessionId: query.sourceSessionId } : {}),
              },
            ),
          ),
        ),
      );
    } catch (error) {
      return workspaceArtifactErrorResponse(context, error);
    }
  });

  app.post(base, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      context,
      deps,
      workspaceId,
      "artifacts:publish",
    );
    const grant = authorization.grant;
    const request = await body(context, CreateWorkspaceArtifactRequest);
    const id = crypto.randomUUID();
    const slugBase = request.slug ?? (normalizeWorkspaceArtifactSlug(request.title) || "artifact");
    const slug = request.slug ?? `${slugBase.slice(0, 87)}-${id.slice(0, 8)}`;
    try {
      const audience = await resolveNewSiteAudience({
        db: deps.db,
        settings: deps.settings,
        grant,
        viewer: await siteViewerForGrant(deps.db, grant),
        requested: request.visibility,
        sourceSessionId: null,
      });
      const content = await prepareContent(deps, grant, {
        ...(request.html !== undefined ? { html: request.html } : {}),
        ...(request.uploadId ? { uploadId: request.uploadId } : {}),
        ...(request.source ? { source: request.source } : {}),
        ...(request.requestedTools ? { requestedTools: request.requestedTools } : {}),
      });
      return context.json(
        await mutationResponse(
          deps,
          grant,
          await createWorkspaceArtifact(deps.db, {
            ...audience,
            accountId: grant.accountId,
            workspaceId,
            artifactId: id,
            slug,
            requestedSlug: request.slug ?? null,
            title: request.title,
            description: request.description ?? null,
            ...(request.avatar !== undefined ? { avatar: request.avatar } : {}),
            ...content,
            ...provenance(grant.subjectId, request.idempotencyKey),
          }),
        ),
        201,
      );
    } catch (error) {
      return workspaceArtifactErrorResponse(context, error);
    }
  });

  app.get(`${base}/:artifactId`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:read");
    try {
      const id = artifactId(context);
      const [detail, pinned] = await Promise.all([
        siteViewerForGrant(deps.db, grant).then((viewer) =>
          getWorkspaceArtifact(deps.db, workspaceId, viewer, id),
        ),
        isAppPinned(deps.db, { accountId: grant.accountId, workspaceId }, id),
      ]);
      const projected = await projectWorkspaceArtifactDetailProvenance(detail, (sessionId) =>
        canReadProvenanceSession(deps, grant, sessionId),
      );
      return context.json(
        WorkspaceArtifactDetailResponse.parse({
          ...projected,
          artifact: { ...projected.artifact, pinned },
        }),
      );
    } catch (error) {
      return workspaceArtifactErrorResponse(context, error);
    }
  });

  // The Site and its current version without its history, for a view that
  // checks every few seconds whether a new version is live. Provenance is
  // left out, as in lists, so the check needs no session reads.
  app.get(`${base}/:artifactId/current`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:read");
    try {
      const id = artifactId(context);
      const [artifact, pinned] = await Promise.all([
        siteViewerForGrant(deps.db, grant).then((viewer) =>
          getWorkspaceArtifactCurrent(deps.db, workspaceId, viewer, id),
        ),
        isAppPinned(deps.db, { accountId: grant.accountId, workspaceId }, id),
      ]);
      return context.json(
        WorkspaceArtifactCurrentResponse.parse({
          artifact: { ...redactWorkspaceArtifactProvenance(artifact), pinned },
        }),
      );
    } catch (error) {
      return workspaceArtifactErrorResponse(context, error);
    }
  });

  app.get(`${base}/:artifactId/html`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:read");
    if (!deps.objectStorage)
      throw new HTTPException(503, {
        message: "Object storage is not configured",
      });
    let ref: Awaited<ReturnType<typeof getWorkspaceArtifactContentRef>>;
    try {
      ref = await getWorkspaceArtifactContentRef(
        deps.db,
        workspaceId,
        await siteViewerForGrant(deps.db, grant),
        artifactId(context),
        parseVersionId(context.req.query("versionId")),
      );
    } catch (error) {
      return workspaceArtifactErrorResponse(context, error);
    }
    const htmlHeaders = {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store",
      // A Site runs its own scripts, but only inside an opaque origin: no
      // same-origin access to the console, and no cross-site embedding.
      "Content-Security-Policy": "sandbox allow-scripts",
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      // Clients read this HTML with fetch and render it in their own frame
      // (the console uses srcdoc). Opening the raw URL downloads it rather
      // than running a publisher-authored page at an app-origin URL.
      ...userContentDispositionHeaders("text/html", "site.html"),
    };
    const assetBase = siteVersionAssetBaseUrl(
      deps.settings.publicBaseUrl,
      context.req.url,
      workspaceId,
      ref,
    );
    if (assetBase) {
      // A multi-file build: the frame needs the version's asset folder as its
      // base. Only the entry HTML is read (it is small; the files are not in it).
      const stored = await retryWhileMissing(
        async () => await deps.objectStorage!.getObjectBytes(ref.contentKey),
      );
      if (!stored) throw new HTTPException(503, { message: "Artifact content is unavailable" });
      return new Response(injectSiteAssetBase(new TextDecoder().decode(stored.bytes), assetBase), {
        headers: htmlHeaders,
      });
    }
    const iterator = readArtifactObject(deps.objectStorage, ref.contentKey);
    return new Response(
      new ReadableStream({
        async pull(controller) {
          try {
            const item = await iterator.next();
            if (item.done) controller.close();
            else controller.enqueue(item.value);
          } catch (error) {
            controller.error(error);
          }
        },
        async cancel() {
          await iterator.return();
        },
      }),
      { headers: htmlHeaders },
    );
  });

  app.get(`${base}/:artifactId/content`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:read");
    if (!deps.objectStorage)
      throw new HTTPException(503, {
        message: "Object storage is not configured",
      });
    const parsedVersion = parseVersionId(context.req.query("versionId"));
    try {
      const ref = await getWorkspaceArtifactContentRef(
        deps.db,
        workspaceId,
        await siteViewerForGrant(deps.db, grant),
        artifactId(context),
        parsedVersion,
      );
      let content: Awaited<ReturnType<typeof readWorkspaceArtifactContent>>;
      try {
        content = await readWorkspaceArtifactContent(deps.objectStorage, ref);
      } catch (error) {
        throw new HTTPException(503, {
          message: error instanceof Error ? error.message : "Artifact content is unavailable",
          cause: error,
        });
      }
      const assetBase = siteVersionAssetBaseUrl(
        deps.settings.publicBaseUrl,
        context.req.url,
        workspaceId,
        ref,
      );
      return context.json(
        WorkspaceArtifactContentResponse.parse({
          artifactId: ref.artifactId,
          versionId: ref.version.id,
          contentType: "text/html",
          contentSha256: ref.version.contentSha256,
          ...content,
          // The stored HTML as published; a frame renders it with this base
          // (`injectSiteAssetBase`), as the `/html` route serves it.
          ...(assetBase ? { assetBaseUrl: assetBase } : {}),
        }),
      );
    } catch (error) {
      return workspaceArtifactErrorResponse(context, error);
    }
  });

  app.post(`${base}/:artifactId/versions`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      context,
      deps,
      workspaceId,
      "artifacts:publish",
    );
    const grant = authorization.grant;
    const request = await body(context, PublishWorkspaceArtifactVersionRequest);
    const id = artifactId(context);
    // A published Site gets no new versions while the platform brake is engaged.
    await requireSiteVersionPublishOpen(deps, { accountId: grant.accountId, workspaceId }, id);
    try {
      const content = await prepareContent(deps, grant, {
        ...(request.html !== undefined ? { html: request.html } : {}),
        ...(request.uploadId ? { uploadId: request.uploadId } : {}),
        ...(request.source ? { source: request.source } : {}),
        ...(request.requestedTools ? { requestedTools: request.requestedTools } : {}),
      });
      return context.json(
        await mutationResponse(
          deps,
          grant,
          await publishedSiteChanged(
            await publishWorkspaceArtifactVersion(deps.db, {
              accountId: grant.accountId,
              workspaceId,
              artifactId: id,
              viewer: await siteViewerForGrant(deps.db, grant),
              expectedCurrentVersionId: request.expectedCurrentVersionId,
              ...(request.title !== undefined ? { title: request.title } : {}),
              ...(request.description !== undefined ? { description: request.description } : {}),
              ...(request.avatar !== undefined ? { avatar: request.avatar } : {}),
              ...content,
              ...provenance(grant.subjectId, request.idempotencyKey),
            }),
            true,
          ),
        ),
      );
    } catch (error) {
      return workspaceArtifactErrorResponse(context, error);
    }
  });

  app.post(`${base}/:artifactId/rollback`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      context,
      deps,
      workspaceId,
      "artifacts:publish",
    );
    const grant = authorization.grant;
    const request = await body(context, RollbackWorkspaceArtifactRequest);
    const id = artifactId(context);
    try {
      return context.json(
        await mutationResponse(
          deps,
          grant,
          await publishedSiteChanged(
            await rollbackWorkspaceArtifact(deps.db, {
              accountId: grant.accountId,
              workspaceId,
              artifactId: id,
              viewer: await siteViewerForGrant(deps.db, grant),
              versionId: request.versionId,
              expectedCurrentVersionId: request.expectedCurrentVersionId,
              reason: request.reason,
              ...provenance(grant.subjectId, request.idempotencyKey),
            }),
            true,
          ),
        ),
      );
    } catch (error) {
      return workspaceArtifactErrorResponse(context, error);
    }
  });

  // A new Site from this Site's current version: the same HTML, source and
  // requested tools, owned by the caller, with the original's visibility. Its
  // publication, Site Data and history stay with the original.
  app.post(`${base}/:artifactId/duplicate`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      context,
      deps,
      workspaceId,
      "artifacts:publish",
    );
    const grant = authorization.grant;
    const request = await body(context, DuplicateWorkspaceArtifactRequest);
    const sourceId = artifactId(context);
    try {
      const viewer = await siteViewerForGrant(deps.db, grant);
      return context.json(
        await mutationResponse(
          deps,
          grant,
          await duplicateWorkspaceArtifact(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            viewer,
            sourceArtifactId: sourceId,
            artifactId: crypto.randomUUID(),
            ...(request.title === undefined ? {} : { title: request.title }),
            defaultTitle: copyTitle,
            slugFor: (title, id) =>
              `${(normalizeWorkspaceArtifactSlug(title) || "artifact").slice(0, 87)}-${id.slice(0, 8)}`,
            resolveAudience: async (visibility) =>
              await resolveNewSiteAudience({
                db: deps.db,
                settings: deps.settings,
                grant,
                viewer,
                requested: visibility,
                sourceSessionId: null,
              }),
            // Its own operation namespace: the key cannot replay a create or another Site's copy.
            ...provenance(grant.subjectId, `duplicate:${sourceId}:${request.idempotencyKey}`),
          }),
        ),
        201,
      );
    } catch (error) {
      return workspaceArtifactErrorResponse(context, error);
    }
  });

  app.patch(`${base}/:artifactId/status`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      context,
      deps,
      workspaceId,
      "artifacts:publish",
    );
    const grant = authorization.grant;
    const request = await body(context, SetWorkspaceArtifactStatusRequest);
    const id = artifactId(context);
    try {
      return context.json(
        await mutationResponse(
          deps,
          grant,
          await publishedSiteChanged(
            await setWorkspaceArtifactStatus(deps.db, {
              accountId: grant.accountId,
              workspaceId,
              artifactId: id,
              viewer: await siteViewerForGrant(deps.db, grant),
              status: request.status,
              expectedCurrentVersionId: request.expectedCurrentVersionId,
              reason: request.reason,
              ...provenance(grant.subjectId, request.idempotencyKey),
            }),
          ),
        ),
      );
    } catch (error) {
      return workspaceArtifactErrorResponse(context, error);
    }
  });

  // The app's icon. Whoever may publish the app may change it; it makes no
  // version and doesn't count as an update.
  app.put(`${base}/:artifactId/avatar`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:publish");
    const request = await body(context, UpdateWorkspaceArtifactAvatarRequest);
    try {
      const artifact = await updateWorkspaceArtifactAvatar(deps.db, {
        workspaceId,
        artifactId: artifactId(context),
        viewer: await siteViewerForGrant(deps.db, grant),
        avatar: request.avatar,
      });
      const projected = await projectWorkspaceArtifactDetailProvenance(
        { artifact, versions: [], events: [], versionsTruncated: false, eventsTruncated: false },
        (sessionId) => canReadProvenanceSession(deps, grant, sessionId),
      );
      return context.json(
        UpdateWorkspaceArtifactAvatarResponse.parse({ artifact: projected.artifact }),
      );
    } catch (error) {
      return workspaceArtifactErrorResponse(context, error);
    }
  });

  // Who can see the Site: the whole workspace, or only its owner. Only the
  // owner changes it, or their agent (see changeSiteAudience).
  app.put(`${base}/:artifactId/visibility`, async (context) => {
    const workspaceId = context.req.param("workspaceId");
    const grant = await requireAccessGrant(context, deps, workspaceId, "artifacts:publish");
    const request = await body(context, UpdateWorkspaceArtifactVisibilityRequest);
    const id = artifactId(context);
    try {
      const artifact = await changeSiteAudience(deps, {
        grant,
        artifactId: id,
        visibility: request.visibility,
      });
      const projected = await projectWorkspaceArtifactDetailProvenance(
        { artifact, versions: [], events: [], versionsTruncated: false, eventsTruncated: false },
        (sessionId) => canReadProvenanceSession(deps, grant, sessionId),
      );
      return context.json(
        UpdateWorkspaceArtifactVisibilityResponse.parse({ artifact: projected.artifact }),
      );
    } catch (error) {
      return workspaceArtifactErrorResponse(context, error);
    }
  });
}
