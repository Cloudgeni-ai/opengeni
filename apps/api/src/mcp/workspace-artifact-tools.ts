import * as z4 from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  type AccessGrant,
  FIRST_PARTY_MCP_CALLER_META_KEY,
  WORKSPACE_ARTIFACT_HTML_MAX_UTF8_BYTES,
  WORKSPACE_ARTIFACT_REQUESTED_TOOLS_MAX,
  WORKSPACE_ARTIFACT_SOURCE_MAX_FILES,
  type WorkspaceArtifactMutationResponse,
  appServerObjectKey,
  normalizeWorkspaceArtifactSlug,
  sandboxFilePublishProgressMessage,
} from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  SessionAuthorizationDeniedError,
  hasPermission,
  resolveNewSiteAudience,
  siteViewerForGrant,
} from "@opengeni/core";
import {
  createWorkspaceArtifact,
  getAppServerManifest,
  getWorkspaceArtifact,
  getWorkspaceArtifactContentRef,
  publishWorkspaceArtifactVersion,
  requireSession,
  rollbackWorkspaceArtifact,
  setWorkspaceArtifactStatus,
} from "@opengeni/db";
import { createHash } from "node:crypto";
import {
  SANDBOX_FILE_PUBLISH_TOOL_WAIT_MS,
  changeWorkspaceFileVisibility,
  codemodeCallExecutionMachine,
  publishSandboxFileArtifact,
} from "../sandbox-file-artifacts";
import { exactAgentAttemptClaims } from "../sandbox/agent-fleet-context";
import { changeSiteAudienceForAgent } from "../site-audience-change";
import { withSitePageScriptWarnings } from "../site-publishing/page-scripts";
import { SITE_PAGE_HEAVY_BYTES, withSitePageSizeWarnings } from "../site-publishing/page-size";
import { sitePlatformBrakeToolRefusal } from "../site-publishing/platform-usage";
import {
  afterSiteArtifactMutation,
  requireSiteVersionPublishOpen,
} from "../site-publishing/service";
import {
  inlineAppSource,
  prepareWorkspaceArtifactPublication,
  prepareWorkspaceArtifactUpload,
  workspaceArtifactDownloads,
} from "../site-uploads";
import {
  projectWorkspaceArtifactDetailProvenance,
  projectWorkspaceArtifactMutationProvenance,
  projectWorkspaceArtifactVersionProvenance,
} from "../workspace-artifact-provenance";
import { AppAvatarInput, avatarFromToolInput } from "./session-profile-tools";
import { ToolArgumentError } from "./tool-refusal";
import { type JsonResult, UUID_TARGET, authorizeFirstPartySession } from "./tool-support";

const sandboxFilePublishInput = {
  path: z4.string().min(1).max(4_096).optional(),
  artifactId: z4.string().uuid().optional(),
  visibility: z4
    .enum(["private", "workspace"])
    .optional()
    .describe(
      '"private" is Only me (only the person you work for); "workspace" is everyone in the workspace.',
    ),
};

export function registerSandboxFileArtifactTool(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  json: JsonResult,
): void {
  server.registerTool(
    "sandbox_file_publish",
    {
      // Sites take the same artifactId path, so they are named only where the
      // grant may change one.
      description: `Publish one file from this session's workspace so the person can open it. Use it for every file you hand over: document, spreadsheet, PDF, image, video, archive or data. Link the result as [Descriptive label](artifact:<artifactId>), or ![Descriptive label](artifact:<artifactId>) to preview an image, video, audio or PDF inline; never give a sandbox: link instead. The artifactId is also the file's workspace file ID, which tools such as a browser upload accept. A new file gets this chat's visibility unless you pass visibility. To change who can open an existing file${hasPermission(grant.permissions, "artifacts:publish") ? " or app" : ""}, such as a generated image, pass its artifactId and visibility instead of path. Check access.whoCanOpen in the result before sharing the link with anyone else.`,
      inputSchema: sandboxFilePublishInput,
    },
    async ({ path, artifactId, visibility }, extra) => {
      await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      if ((path === undefined) === (artifactId === undefined))
        throw new ToolArgumentError("Pass exactly one of path or artifactId.");
      if (artifactId !== undefined) {
        if (!visibility)
          throw new ToolArgumentError(
            "Pass visibility with artifactId to change who can open that file.",
          );
        const change = { grant, artifactId, visibility };
        const fileAccess = await changeWorkspaceFileVisibility(deps, change);
        if (fileAccess)
          return json({
            ...fileAccess,
            artifactReference: `[Open file](artifact:${artifactId})`,
          });
        return json(await changeSiteAudienceForAgent(deps, change));
      }
      const session = await requireSession(deps.db, grant.workspaceId, sessionId);
      // A Codemode call names its operation in the worker's trusted call
      // metadata; code that a run_on exec runs on another machine publishes
      // that machine's file (see codemodeCallExecutionMachine).
      const operationId = extra?._meta?.["opengeniOperationId"];
      const executionMachine = await codemodeCallExecutionMachine(deps, {
        grant,
        sessionId,
        codemodeOperationId:
          extra?._meta?.[FIRST_PARTY_MCP_CALLER_META_KEY] === "codemode" &&
          typeof operationId === "string" &&
          UUID_TARGET.test(operationId)
            ? operationId
            : null,
      });
      // A large file uploads from the sandbox as a job that outlives this
      // call; a call that would outlast the tool call's own time limit
      // returns its progress, and calling again follows the same upload.
      const receipt = await publishSandboxFileArtifact(deps, {
        grant,
        session,
        path: path!,
        visibility,
        executionMachine,
        waitMs: SANDBOX_FILE_PUBLISH_TOOL_WAIT_MS,
        stopSignal: extra?.signal,
      });
      if (receipt.type === "sandbox_file_upload") {
        return json({
          state: receipt.state,
          sandboxPath: receipt.sandboxPath,
          sizeBytes: receipt.sizeBytes,
          transferredBytes: receipt.transferredBytes,
          message: sandboxFilePublishProgressMessage(receipt),
        });
      }
      return json({
        ...receipt,
        artifactReference: `[Open file](artifact:${receipt.artifact.artifactId})`,
      });
    },
  );
}

const artifactsGetSourceInput = {
  artifactId: z4.string().uuid(),
  versionId: z4.string().uuid().optional(),
};

const artifactsCreateInput = {
  title: z4.string().min(1).max(120),
  description: z4.string().max(2000).nullable().optional(),
  slug: z4
    .string()
    .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/)
    .max(96)
    .optional(),
  html: z4.string().min(1).max(WORKSPACE_ARTIFACT_HTML_MAX_UTF8_BYTES).optional(),
  uploadId: z4.string().uuid().optional(),
  source: z4
    .object({
      entrypoint: z4.string().min(1).max(256),
      files: z4
        .array(
          z4.object({
            path: z4.string().min(1).max(256),
            content: z4.string(),
          }),
        )
        .min(1)
        .max(WORKSPACE_ARTIFACT_SOURCE_MAX_FILES),
    })
    .optional(),
  requestedTools: z4
    .array(
      z4.object({
        serverId: z4.string().min(1).max(256),
        toolName: z4.string().min(1).max(512),
      }),
    )
    .max(WORKSPACE_ARTIFACT_REQUESTED_TOOLS_MAX)
    .optional(),
  avatar: AppAvatarInput,
  visibility: z4.enum(["private", "workspace"]).optional(),
  idempotencyKey: z4.string().min(1).max(200),
};

const artifactsPublishInput = {
  artifactId: z4.string().uuid(),
  expectedCurrentVersionId: z4.string().uuid(),
  title: z4.string().min(1).max(120).optional(),
  description: z4.string().max(2000).nullable().optional(),
  avatar: AppAvatarInput,
  html: z4.string().min(1).max(WORKSPACE_ARTIFACT_HTML_MAX_UTF8_BYTES).optional(),
  uploadId: z4.string().uuid().optional(),
  source: z4
    .object({
      entrypoint: z4.string().min(1).max(256),
      files: z4
        .array(
          z4.object({
            path: z4.string().min(1).max(256),
            content: z4.string(),
          }),
        )
        .min(1)
        .max(WORKSPACE_ARTIFACT_SOURCE_MAX_FILES),
    })
    .optional(),
  requestedTools: z4
    .array(
      z4.object({
        serverId: z4.string().min(1).max(256),
        toolName: z4.string().min(1).max(512),
      }),
    )
    .max(WORKSPACE_ARTIFACT_REQUESTED_TOOLS_MAX)
    .optional(),
  idempotencyKey: z4.string().min(1).max(200),
};

const artifactsRollbackInput = {
  artifactId: z4.string().uuid(),
  versionId: z4.string().uuid(),
  expectedCurrentVersionId: z4.string().uuid(),
  reason: z4.string().min(1).max(4096),
  idempotencyKey: z4.string().min(1).max(200),
};

const artifactsArchiveInput = {
  artifactId: z4.string().uuid(),
  expectedCurrentVersionId: z4.string().uuid(),
  reason: z4.string().min(1).max(4096),
  idempotencyKey: z4.string().min(1).max(200),
};

const artifactsRestoreInput = {
  artifactId: z4.string().uuid(),
  expectedCurrentVersionId: z4.string().uuid(),
  reason: z4.string().min(1).max(4096),
  idempotencyKey: z4.string().min(1).max(200),
};

export function registerWorkspaceArtifactTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  json: JsonResult,
): void {
  const attempt = () => {
    const claims = exactAgentAttemptClaims(grant);
    if (!claims) throw new Error("Exact signed artifact attempt authority is required.");
    return claims;
  };
  const authorize = async () => {
    await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
  };
  const canReadProvenanceSession = (sourceSessionId: string): Promise<boolean> =>
    authorizeFirstPartySession(deps, grant, sourceSessionId, "session.read")
      .then(() => true)
      .catch((error) => {
        if (error instanceof SessionAuthorizationDeniedError) return false;
        throw error;
      });
  const mutation = async (response: WorkspaceArtifactMutationResponse) => ({
    ...(await projectWorkspaceArtifactMutationProvenance(response, canReadProvenanceSession)),
    artifactReference: `[Open app](artifact:${response.artifact.id})`,
  });
  // A published Site follows its Site here exactly as through the API routes:
  // the same hook resyncs the edge and scans a version that became current.
  const siteMutation = async (response: WorkspaceArtifactMutationResponse, scan: boolean) =>
    await mutation(await afterSiteArtifactMutation(deps, response, { scan }));

  const prepare = (
    html: string | undefined,
    source?: {
      entrypoint: string;
      files: Array<{ path: string; content: string }>;
    },
    requestedTools?: Array<{ serverId: string; toolName: string }>,
    uploadId?: string,
  ) => {
    if (!deps.objectStorage) throw new Error("Object storage is not configured");
    return prepareWorkspaceArtifactPublication(deps, grant, {
      ...(html === undefined ? {} : { html }),
      ...(uploadId ? { uploadId } : {}),
      ...(source ? { source } : {}),
      ...(requestedTools ? { requestedTools } : {}),
    });
  };
  // The published page's HTML, for its script warnings: inline HTML as sent,
  // an upload read back from storage. Null when it is too heavy to read,
  // can't be read or takes over a second; the publish never fails for this.
  const publishedHtml = async (
    prepared: { contentKey: string; sizeBytes: number },
    html: string | undefined,
  ): Promise<string | null> => {
    if (html !== undefined) return html;
    if (prepared.sizeBytes > SITE_PAGE_HEAVY_BYTES || !deps.objectStorage) return null;
    const storage = deps.objectStorage;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        storage
          .getObjectBytes(prepared.contentKey)
          .then((object) => (object ? new TextDecoder().decode(object.bytes) : null)),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 1000);
        }),
      ]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  const provenance = (
    idempotencyKey: string,
    sourceToolName:
      | "artifacts_create"
      | "artifacts_publish"
      | "artifacts_rollback"
      | "artifacts_archive"
      | "artifacts_restore",
  ) => {
    const claims = attempt();
    return {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      operationKey: `attempt:${createHash("sha256")
        .update(`${claims.sessionId}:${claims.turnId}:${idempotencyKey}`)
        .digest("hex")}`,
      actorSubjectId: grant.subjectId,
      sourceSessionId: claims.sessionId,
      sourceTurnId: claims.turnId,
      sourceAttemptId: claims.attemptId,
      sourceExecutionGeneration: claims.executionGeneration,
      sourceToolName,
    };
  };

  server.registerTool(
    "artifacts_prepare_upload",
    {
      description:
        'Get signed upload URLs for an app\'s HTML, optional source JSON, for a multi-file build optional assets JSON {files: [{path, base64}]} holding every build file beside the entry HTML, and optional server code JSON {main, files: [{path, content}], tools?, egress?, secrets?} (see the sites Skill; omit it to keep the current code, {"files": []} removes it). Upload with curl or fetch, then pass uploadId to artifacts_create/artifacts_publish. No hashes or sizes needed. Source and assets uploads may be omitted for single-file apps.',
      inputSchema: {},
    },
    async () => {
      await authorize();
      return json(await prepareWorkspaceArtifactUpload(deps, grant));
    },
  );

  server.registerTool(
    "artifacts_get_source",
    {
      description:
        "Get artifact metadata, version id, and the version's source: its source JSON (or HTML when source is null; edit the HTML then) and its server code files (server, null without code). Each comes with a signed download URL, and with its text in content when the whole app is small; download only what has no content, with curl or Bun. Omit versionId for the current version.",
      inputSchema: artifactsGetSourceInput,
    },
    async ({ artifactId, versionId }) => {
      await authorize();
      if (!deps.objectStorage) throw new Error("Object storage is not configured");
      const viewer = await siteViewerForGrant(deps.db, grant);
      const [rawDetail, ref] = await Promise.all([
        getWorkspaceArtifact(deps.db, grant.workspaceId, viewer, artifactId),
        getWorkspaceArtifactContentRef(deps.db, grant.workspaceId, viewer, artifactId, versionId),
      ]);
      const sourceAuthorizations = new Map<string, Promise<boolean>>();
      const canReadSourceSession = (sourceSessionId: string): Promise<boolean> => {
        const existing = sourceAuthorizations.get(sourceSessionId);
        if (existing) return existing;
        const decision = canReadProvenanceSession(sourceSessionId);
        sourceAuthorizations.set(sourceSessionId, decision);
        return decision;
      };
      const [detail, projectedVersion] = await Promise.all([
        projectWorkspaceArtifactDetailProvenance(rawDetail, canReadSourceSession),
        projectWorkspaceArtifactVersionProvenance(ref.version, canReadSourceSession),
      ]);
      const storage = deps.objectStorage;
      const [downloads, serverManifest] = await Promise.all([
        workspaceArtifactDownloads(storage, ref, "sandbox"),
        getAppServerManifest(deps.db, grant.workspaceId, artifactId, ref.version.id),
      ]);
      const inline = await inlineAppSource(
        storage,
        ref,
        (serverManifest?.files ?? []).map((file) => ({
          key: appServerObjectKey(grant.workspaceId, file.sha256),
          sizeBytes: file.sizeBytes,
        })),
      );
      if (inline.page !== null) {
        if (downloads.source) Object.assign(downloads.source, { content: inline.page });
        else Object.assign(downloads.html, { content: inline.page });
      }
      // The version's server code: download each file to edit it, then upload
      // the whole bundle again ({main, files, tools, egress, secrets,
      // toolResults}); keeping toolResults keeps what env.tools.call returns.
      const serverCode = serverManifest
        ? {
            main: serverManifest.main,
            tools: serverManifest.tools ?? [],
            egress: serverManifest.egress,
            secrets: serverManifest.secrets,
            toolResults: serverManifest.toolResults ?? "raw",
            files: await Promise.all(
              serverManifest.files.map(async (file, index) => {
                const signed = await storage.createGetUrl({
                  key: appServerObjectKey(grant.workspaceId, file.sha256),
                  audience: "sandbox",
                });
                const content = inline.server[index] ?? null;
                return {
                  path: file.path,
                  url: signed.url,
                  expiresAt: signed.expiresAt,
                  ...(content === null ? {} : { content }),
                };
              }),
            ),
          }
        : null;
      return json({
        detail,
        version: projectedVersion,
        downloads,
        server: serverCode,
        artifactReference: `[Open app](artifact:${artifactId})`,
      });
    },
  );

  server.registerTool(
    "artifacts_create",
    {
      description:
        'Create and publish an app from a complete HTML document. Its audience follows this chat unless you set visibility: in an Only me chat it is Only me (just the person you act for can see it; they can share it with the workspace from the app page, and in a Personal workspace publishing it to the web shares it), otherwise everyone in the workspace can open it. Set visibility to "workspace" or "private" only when the person asks for that audience. The exact HTML runs in an opaque-origin sandboxed iframe with JavaScript, external resources, forms, popups, and downloads enabled, but without parent-origin authority or top-level navigation. Keep the HTML small: compress images and link video or large media instead of embedding them; the result lists warnings for a heavy page and for inline scripts that fail before they run.',
      inputSchema: artifactsCreateInput,
    },
    async ({
      title,
      description,
      slug,
      html,
      source,
      requestedTools,
      avatar,
      visibility,
      idempotencyKey,
      uploadId,
    }) => {
      await authorize();
      const exactAvatar = avatarFromToolInput(avatar);
      const audience = await resolveNewSiteAudience({
        db: deps.db,
        settings: deps.settings,
        grant,
        viewer: await siteViewerForGrant(deps.db, grant),
        requested: visibility,
        sourceSessionId: attempt().sessionId,
      });
      const artifactId = crypto.randomUUID();
      const slugBase = slug ?? (normalizeWorkspaceArtifactSlug(title) || "artifact");
      const resolvedSlug = slug ?? `${slugBase.slice(0, 87)}-${artifactId.slice(0, 8)}`;
      const prepared = await prepare(html, source, requestedTools, uploadId);
      return json(
        withSitePageScriptWarnings(
          withSitePageSizeWarnings(
            await mutation(
              await createWorkspaceArtifact(deps.db, {
                artifactId,
                slug: resolvedSlug,
                requestedSlug: slug ?? null,
                title,
                description: description ?? null,
                ...(exactAvatar !== undefined ? { avatar: exactAvatar } : {}),
                ...audience,
                ...prepared,
                ...provenance(idempotencyKey, "artifacts_create"),
              }),
            ),
          ),
          await publishedHtml(prepared, html),
        ),
      );
    },
  );

  server.registerTool(
    "artifacts_publish",
    {
      description:
        "Publish a new immutable HTML version. The exact HTML runs in an opaque-origin sandboxed iframe. First read the current source and pass its version id for optimistic concurrency. The result lists warnings for a heavy page (embedded images or video: compress or link them instead) and for inline scripts that fail before they run.",
      inputSchema: artifactsPublishInput,
    },
    async ({
      artifactId,
      expectedCurrentVersionId,
      title,
      description,
      html,
      uploadId,
      source,
      requestedTools,
      avatar,
      idempotencyKey,
    }) => {
      await authorize();
      const exactAvatar = avatarFromToolInput(avatar);

      const braked = await sitePlatformBrakeToolRefusal(() =>
        requireSiteVersionPublishOpen(
          deps,
          { accountId: grant.accountId, workspaceId: grant.workspaceId },
          artifactId,
        ),
      );
      if (braked) return braked;
      const viewer = await siteViewerForGrant(deps.db, grant);
      const prepared = await prepare(html, source, requestedTools, uploadId);
      return json(
        withSitePageScriptWarnings(
          withSitePageSizeWarnings(
            await siteMutation(
              await publishWorkspaceArtifactVersion(deps.db, {
                artifactId,
                viewer,
                expectedCurrentVersionId,
                ...(title !== undefined ? { title } : {}),
                ...(description !== undefined ? { description } : {}),
                ...(exactAvatar !== undefined ? { avatar: exactAvatar } : {}),
                ...prepared,
                ...provenance(idempotencyKey, "artifacts_publish"),
              }),
              true,
            ),
          ),
          await publishedHtml(prepared, html),
        ),
      );
    },
  );

  server.registerTool(
    "artifacts_rollback",
    {
      description:
        "Promote an existing immutable artifact version back to current without rewriting history.",
      inputSchema: artifactsRollbackInput,
    },
    async ({ artifactId, versionId, expectedCurrentVersionId, reason, idempotencyKey }) => {
      await authorize();

      return json(
        await siteMutation(
          await rollbackWorkspaceArtifact(deps.db, {
            artifactId,
            viewer: await siteViewerForGrant(deps.db, grant),
            versionId,
            expectedCurrentVersionId,
            reason,
            ...provenance(idempotencyKey, "artifacts_rollback"),
          }),
          true,
        ),
      );
    },
  );

  server.registerTool(
    "artifacts_archive",
    {
      description:
        "Unpublish an active workspace artifact without deleting its immutable versions or retained source.",
      inputSchema: artifactsArchiveInput,
    },
    async ({ artifactId, expectedCurrentVersionId, reason, idempotencyKey }) => {
      await authorize();

      return json(
        await siteMutation(
          await setWorkspaceArtifactStatus(deps.db, {
            artifactId,
            viewer: await siteViewerForGrant(deps.db, grant),
            status: "archived",
            expectedCurrentVersionId,
            reason,
            ...provenance(idempotencyKey, "artifacts_archive"),
          }),
          false,
        ),
      );
    },
  );

  server.registerTool(
    "artifacts_restore",
    {
      description:
        "Republish an archived workspace artifact at its unchanged current immutable version.",
      inputSchema: artifactsRestoreInput,
    },
    async ({ artifactId, expectedCurrentVersionId, reason, idempotencyKey }) => {
      await authorize();

      return json(
        await siteMutation(
          await setWorkspaceArtifactStatus(deps.db, {
            artifactId,
            viewer: await siteViewerForGrant(deps.db, grant),
            status: "active",
            expectedCurrentVersionId,
            reason,
            ...provenance(idempotencyKey, "artifacts_restore"),
          }),
          false,
        ),
      );
    },
  );
}
