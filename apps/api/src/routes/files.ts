import { readSessionAttachmentFiles } from "@opengeni/core";
import { createHash } from "node:crypto";
import { ZodError } from "zod";
import {
  CompleteFileUploadResponse,
  CreateFileUploadRequest,
  CreateFileUploadResponse,
  FileAsset,
  FileListRequest,
  FileListResponse,
  FileDownloadUrlResponse,
  MAX_INLINE_MODEL_ATTACHMENT_BYTES,
  UpdateFileReachRequest,
  UpdateFileReachResponse,
  DeleteFileResponse,
  UpdateFileVisibilityRequest,
  UpdateFileVisibilityResponse,
  RETAINED_OUTPUT_DEFAULT_PAGE_BYTES,
  RETAINED_OUTPUT_MAX_PAGE_BYTES,
  RetainedArtifactMetadataSchema,
  retainedArtifactReferenceFromFile,
  retainedGeneratedImageReferenceFromFile,
  retainedGeneratedVideoReferenceFromFile,
  retainedScreenshotReferenceFromFile,
  retainedRecordingExcerptReferenceFromFile,
  retainedSessionMediaKindFromObjectKey,
  VideoArtifactPlaybackSource,
  resolveRetainedOutputRange,
  type RetainedArtifactMetadata,
  type RetainedOutputUnavailableReason,
} from "@opengeni/contracts";
import {
  withSessionRlsActorContext,
  claimFileUploadCleanup,
  completeFileUploadCleanup,
  completeFileUpload,
  createFileUpload,
  deletePublishedFile,
  getFileUpload,
  getGeneratedImageArtifact,
  recordAuditEvent,
  getGeneratedVideoArtifact,
  fileAssetFromRow,
  getFilesForSubject,
  isFilePrivateToAnother,
  listFilesForSubject,
  requireWorkspace,
  getRetainedFileArtifact,
  getRetainedScreenshotArtifact,
  requireFileForSubject,
  type RetainedFileArtifact,
  type GeneratedImageArtifact,
  type GeneratedVideoArtifact,
  type RetainedScreenshotArtifact,
} from "@opengeni/db";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  changeFileReach,
  changeFileVisibility,
  fileAccessFor,
  fileOwnerContextForAccess,
  requireAccessGrantAuthorization,
  grantHasAgentAttemptAuthority,
  requireAccessGrant,
  requireSessionAuthorization,
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
} from "@opengeni/core";
import {
  assertOrganizationNotSuspended,
  recordWorkspaceUsage,
  requireLimit,
  sanitizeWorkspaceFilename,
} from "@opengeni/core";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  abortObjectUpload,
  completeObjectUpload,
  createObjectUpload,
  objectUploadRecord,
  ObjectTooLargeError,
  ObjectUploadIncompleteError,
  objectStorageMaxObjectBytes,
  retryWhileMissing,
} from "@opengeni/storage";
import { createApiMcpTransport } from "../mcp/transport";
import { buildFilesMcpServer } from "../mcp/files";
import { userContentResponseHeaders, userContentSignedGetUrlOptions } from "../http/user-content";
import { mcpOAuthAuthenticateHeader, resolveMcpOAuthRouteAccess } from "../mcp-oauth";
import { requireCallingWorkspaceContentExchange } from "../mcp/workspace-content-flow";
import { withAccessGrantSessionRlsContext, withAgentToolSurfaceContext } from "../access-grant-rls";
import { buildWorkspaceToolGatewayMcpServer } from "../workspace-tool-gateway/call";
import { prepareMcpOAuthWorkspaceToolGateway } from "../workspace-tool-gateway/prepare";
import { parseRequestJson, parseRequestQuery } from "../http/request-body";
import { ApiHttpError } from "../http/api-error";
import { errorMessage } from "@opengeni/contracts/values";
import { fileAuthoritySubjectIdForGrant } from "../file-authority";

export function registerFileRoutes(app: Hono, deps: ApiRouteDeps): void {
  const { db, objectStorage } = deps;

  const fileRequestAuthority = new WeakMap<
    Request,
    { owner: string | null; agent: boolean; person: string | null }
  >();
  /** Who can open a file, for the person or agent that uploaded or shared it. */
  const withFileAccess = async (workspaceId: string, file: FileAsset): Promise<FileAsset> => ({
    ...file,
    access: await fileAccessFor(db, { workspace: await requireWorkspace(db, workspaceId), file }),
  });
  // This scope covers metadata, original bytes, range reads and finalization.
  // A service/agent subject string alone cannot unlock a personal attachment.
  for (const path of [
    "/v1/workspaces/:workspaceId/files",
    "/v1/workspaces/:workspaceId/files/*",
    "/v1/workspaces/:workspaceId/artifacts/*",
    "/v1/workspaces/:workspaceId/sessions/:sessionId/artifacts/*",
  ]) {
    app.use(path, async (c, next) => {
      const permission = c.req.path.includes("/files/uploads") ? "files:upload" : "files:read";
      const access = await requireAccessGrantAuthorization(
        c,
        deps,
        c.req.param("workspaceId") ?? "",
        permission,
      );
      const actor = await fileOwnerContextForAccess(deps, access, permission);
      const agent = access.grant.principalKind === "agent_attempt";
      fileRequestAuthority.set(c.req.raw, {
        owner: actor.privateFileOwnerSubjectId ?? null,
        agent,
        // The human this request acts for: the caller, or an agent's turn initiator.
        person: agent
          ? (actor.initiatingHumanSubjectId ?? null)
          : (actor.privateFileOwnerSubjectId ?? null),
      });
      return withSessionRlsActorContext(actor, next);
    });
  }

  app.all("/v1/workspaces/:workspaceId/mcp/files", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    let oauthAccess: Awaited<ReturnType<typeof resolveMcpOAuthRouteAccess>>;
    try {
      oauthAccess = await resolveMcpOAuthRouteAccess(deps, c.req.raw, workspaceId);
    } catch (error) {
      if (error instanceof HTTPException && error.status === 401) {
        c.header("www-authenticate", mcpOAuthAuthenticateHeader(deps, new URL(c.req.url).pathname));
      }
      throw error;
    }
    if (oauthAccess) {
      return await withAccessGrantSessionRlsContext(deps, oauthAccess.grant, async () => {
        const prepared = await prepareMcpOAuthWorkspaceToolGateway(
          deps,
          oauthAccess.grant,
          oauthAccess.allowedToolIdentities,
        );
        const transport = createApiMcpTransport({
          enableJsonResponse: true,
        });
        const server = buildWorkspaceToolGatewayMcpServer(
          prepared,
          oauthAccess.grant,
          deps.observability,
        );
        try {
          await server.connect(transport);
          return await transport.handleRequest(c.req.raw);
        } finally {
          await Promise.allSettled([server.close(), prepared.close()]);
        }
      });
    }
    let access: Awaited<ReturnType<typeof requireAccessGrantAuthorization>>;
    try {
      access = await requireAccessGrantAuthorization(c, deps, workspaceId, "files:read");
    } catch (error) {
      if (deps.settings.mcpOauthEnabled && error instanceof HTTPException && error.status === 401) {
        c.header("www-authenticate", mcpOAuthAuthenticateHeader(deps, new URL(c.req.url).pathname));
      }
      throw error;
    }
    const { grant } = access;
    // Another Opengeni workspace calling: EU-only content stays in EU-only
    // workspaces.
    await requireCallingWorkspaceContentExchange(deps.db, c.req.raw, {
      workspaceId: grant.workspaceId,
    });
    return await withAgentToolSurfaceContext(deps, grant, async (limitToTurnPerson) => {
      const transport = createApiMcpTransport({
        enableJsonResponse: true,
      });
      const server = buildFilesMcpServer(deps, access);
      limitToTurnPerson();
      await server.connect(transport);
      return await transport.handleRequest(c.req.raw);
    });
  });

  app.post("/v1/workspaces/:workspaceId/files/uploads", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "files:upload");
    // A suspended organization cannot upload (docs/deployment.md,
    // "Free compute bounds").
    await assertOrganizationNotSuspended(db, {
      accountId: grant.accountId,
      subjectId: grant.subjectId,
    });
    if (!objectStorage) {
      throw new HTTPException(503, {
        message: "object storage is not configured",
      });
    }
    const payload = await parseRequestJson(c, CreateFileUploadRequest);
    // An app-shot describes a screenshot; on anything else it would be text
    // the model reads about a file that shows something different.
    if (payload.appShot && !payload.contentType.toLowerCase().startsWith("image/")) {
      throw new HTTPException(422, { message: "An app-shot must be an image upload." });
    }
    const authority = fileRequestAuthority.get(c.req.raw);
    const privateOwner = authority?.owner ?? null;
    const workspace = await requireWorkspace(db, workspaceId);
    // A person's upload is shared unless they choose Only me. An agent's
    // follows its chat (Only me in an Only me chat) unless it chooses, on its
    // owner's behalf. A personal workspace follows the same rule.
    const personal = payload.scope
      ? payload.scope === "personal"
      : Boolean(authority?.agent && privateOwner !== null);
    if (personal && !privateOwner)
      throw new HTTPException(403, {
        message: authority?.agent
          ? "An agent in a shared chat can't upload an Only me file. Upload it, then limit it to its owner."
          : "Personal uploads require the authenticated owner",
      });
    await requireLimit(deps, {
      accountId: grant.accountId,
      workspaceId,
      action: "file:upload",
      quantity: payload.sizeBytes,
    });
    const fileId = crypto.randomUUID();
    const safeFilename = sanitizeFilename(payload.filename);
    const objectKey = `workspaces/${workspaceId}/files/${fileId}/original/${safeFilename}`;
    // The only size limit is the storage backend's own: what it stores per
    // object for an uploader that sends parts, else what one PUT carries.
    let signed: Awaited<ReturnType<typeof createObjectUpload>>;
    try {
      signed = await createObjectUpload(objectStorage, {
        key: objectKey,
        contentType: payload.contentType,
        ...(payload.sha256 ? { sha256: payload.sha256 } : {}),
        sizeBytes: payload.sizeBytes,
        allowMultipart: payload.multipart === true,
      });
    } catch (error) {
      if (error instanceof ObjectTooLargeError) {
        throw new HTTPException(413, {
          message:
            error.reason === "single_put_limit"
              ? `the file is larger than one upload request to this storage accepts (${error.maxBytes} bytes); upload it in parts by setting multipart: true`
              : `the file is larger than this storage accepts per file (${error.maxBytes} bytes)`,
        });
      }
      throw error;
    }
    const maxSizeBytes =
      payload.multipart === true
        ? objectStorageMaxObjectBytes(objectStorage)
        : objectStorage.maxSinglePutSizeBytes;
    const upload = await createFileUpload(db, {
      accountId: grant.accountId,
      workspaceId,
      fileId,
      privateOwnerSubjectId: personal ? privateOwner : null,
      filename: payload.filename,
      safeFilename,
      contentType: payload.contentType,
      sizeBytes: payload.sizeBytes,
      sha256: payload.sha256 ?? null,
      bucket: objectStorage.bucket,
      objectKey,
      expiresAt: signed.expiresAt,
      objectUpload: objectUploadRecord(signed),
      appShot: payload.appShot ?? null,
      // Only a text upload is a pasted text; on anything else the count is
      // ignored rather than refused, so the upload still goes through.
      pastedTextLines:
        payload.pastedText && payload.contentType.toLowerCase().startsWith("text/")
          ? payload.pastedText.lines
          : null,
    });
    // Every principal-facing signed URL issuance is a
    // metadata-only audit fact. Awaited before the URL leaves the platform:
    // no recorded fact, no bearer capability. Never the URL or object key.
    await recordAuditEvent(db, {
      accountId: grant.accountId,
      workspaceId,
      subjectId: grant.subjectId,
      action: "file.signed_upload.issued",
      targetType: "workspace_file",
      targetId: fileId,
      metadata: {
        fileId,
        contentType: payload.contentType,
        sizeBytes: payload.sizeBytes,
        expiresAt: signed.expiresAt.toISOString(),
      },
    });
    return c.json(
      CreateFileUploadResponse.parse({
        fileId: upload.file.id,
        uploadId: upload.uploadId,
        ...(signed.kind === "single"
          ? { putUrl: signed.url, requiredHeaders: signed.requiredHeaders }
          : {
              putUrl: signed.parts[0]!.url,
              requiredHeaders: signed.parts[0]!.requiredHeaders,
              parts: signed.parts,
            }),
        expiresAt: upload.expiresAt,
        maxSizeBytes,
        access: await fileAccessFor(db, {
          workspace,
          file: { scope: personal ? "personal" : "workspace", ownerSubjectId: privateOwner },
        }),
      }),
      201,
    );
  });

  app.post("/v1/workspaces/:workspaceId/files/uploads/:uploadId/complete", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "files:upload");
    if (!objectStorage) {
      throw new HTTPException(503, {
        message: "object storage is not configured",
      });
    }
    const upload = await getFileUpload(db, workspaceId, c.req.param("uploadId"));
    if (!upload) {
      throw new HTTPException(404, { message: "file upload not found" });
    }
    const recordUploadedFileUsage = async (file: typeof upload.file): Promise<void> => {
      await recordWorkspaceUsage(deps, {
        accountId: grant.accountId,
        workspaceId,
        subjectId: grant.subjectId,
        eventType: "file.uploaded",
        quantity: file.sizeBytes,
        unit: "byte",
        sourceResourceType: "file",
        sourceResourceId: file.id,
        idempotencyKey: `file.uploaded:${workspaceId}:${file.id}`,
      });
    };
    const completeAndRecordUsage = async (computedSha256?: string): Promise<typeof upload.file> => {
      let file: typeof upload.file;
      try {
        file = await completeFileUpload(db, workspaceId, upload.id, { computedSha256 });
      } catch (error) {
        // HEAD runs outside the DB transaction. If the expiry reaper claims the
        // row in that window, report the durable state instead of leaking an
        // internal 500. A concurrent successful finalize remains a normal
        // idempotent completion and still repairs usage below.
        const current = await getFileUpload(db, workspaceId, upload.id);
        if (current?.status === "completed" && current.file.status === "ready") {
          file = current.file;
        } else if (current && current.status !== "pending") {
          throw new HTTPException(409, {
            message: `file upload is ${publicFileUploadStatus(current.status)}`,
          });
        } else {
          throw error;
        }
      }
      await recordUploadedFileUsage(file);
      return file;
    };
    const rejectAndCleanObject = async (
      status: 409 | 422,
      message: string,
      terminalStatus: "failed" | "expired",
    ): Promise<typeof upload.file> => {
      const claim = await claimFileUploadCleanup(db, {
        workspaceId,
        uploadId: upload.id,
        fileId: upload.file.id,
      });
      // A concurrent valid finalize may have committed while this request was
      // checking expiry/provider metadata. Never delete that ready object's
      // key; preserve normal idempotent finalize and repair usage instead.
      if (claim.outcome === "completed") {
        await recordUploadedFileUsage(claim.file);
        return claim.file;
      }
      if (claim.outcome === "unavailable") {
        throw new HTTPException(409, {
          message: `file upload is ${publicFileUploadStatus(claim.status)}`,
        });
      }
      try {
        // Parts left behind only cost storage until the bucket's own cleanup
        // clears them; the object itself must go either way.
        await abortObjectUpload(objectStorage, upload.file.objectKey, upload.objectUpload).catch(
          (error: unknown) =>
            deps.observability?.warn("file upload parts were not discarded", {
              workspaceId,
              fileId: upload.file.id,
              uploadId: upload.id,
              error: errorMessage(error),
            }),
        );
        await objectStorage.deleteObject(upload.file.objectKey);
      } catch (error) {
        // The row remains cleanup_pending and the file non-ready. The global
        // reaper can reclaim the idempotent delete after its claim timeout.
        deps.observability?.warn(
          "file upload rejection cleanup failed; claim remains reclaimable",
          {
            workspaceId,
            fileId: upload.file.id,
            uploadId: upload.id,
            error: errorMessage(error),
          },
        );
        throw new HTTPException(status, { message });
      }
      const settled = await completeFileUploadCleanup(db, {
        accountId: grant.accountId,
        workspaceId,
        uploadId: upload.id,
        fileId: upload.file.id,
        terminalStatus,
      });
      if (!settled) {
        throw new HTTPException(409, {
          message: "file upload cleanup claim was superseded",
        });
      }
      throw new HTTPException(status, { message });
    };
    // A client can lose the response after the server commits completion, or two
    // tabs can race the same completion request. A ready object is durable and
    // safe to return again. Re-enter the row-locked DB finalize and retry the
    // idempotent usage write before returning: the previous request may have
    // died after completion committed but before `file.uploaded` was recorded.
    if (upload.status === "completed" && upload.file.status === "ready") {
      const file = await completeAndRecordUsage();
      return c.json(
        CompleteFileUploadResponse.parse({ file: await withFileAccess(workspaceId, file) }),
      );
    }
    if (upload.status !== "pending") {
      throw new HTTPException(409, {
        message: `file upload is ${publicFileUploadStatus(upload.status)}`,
      });
    }
    if (upload.expiresAt.getTime() < Date.now()) {
      const file = await rejectAndCleanObject(409, "file upload has expired", "expired");
      return c.json(
        CompleteFileUploadResponse.parse({ file: await withFileAccess(workspaceId, file) }),
      );
    }
    // An upload in parts becomes an object only when the parts the backend
    // recorded are joined. A missing part leaves the upload pending, so the
    // client can send it and complete again.
    try {
      await completeObjectUpload(objectStorage, {
        key: upload.file.objectKey,
        contentType: upload.file.contentType,
        sha256: upload.file.sha256,
        sizeBytes: upload.file.sizeBytes,
        upload: upload.objectUpload,
      });
    } catch (error) {
      if (error instanceof ObjectUploadIncompleteError) {
        throw new HTTPException(409, { message: error.message });
      }
      throw error;
    }
    const head = await retryWhileMissing(async () => {
      if (!(await objectStorage.fileExists(upload.file))) return null;
      return await objectStorage.headFile(upload.file);
    });
    if (!head) {
      throw new HTTPException(409, { message: "uploaded object is not available" });
    }
    if (Number(head.ContentLength ?? -1) !== upload.file.sizeBytes) {
      const file = await rejectAndCleanObject(
        422,
        "uploaded object size does not match file metadata",
        "failed",
      );
      return c.json(
        CompleteFileUploadResponse.parse({ file: await withFileAccess(workspaceId, file) }),
      );
    }
    if (
      upload.file.contentType &&
      head.ContentType &&
      head.ContentType !== upload.file.contentType
    ) {
      const file = await rejectAndCleanObject(
        422,
        "uploaded object content type does not match file metadata",
        "failed",
      );
      return c.json(
        CompleteFileUploadResponse.parse({ file: await withFileAccess(workspaceId, file) }),
      );
    }
    if (upload.file.sha256 && head.Metadata?.sha256 !== upload.file.sha256) {
      const file = await rejectAndCleanObject(
        422,
        "uploaded object checksum metadata does not match file metadata",
        "failed",
      );
      return c.json(
        CompleteFileUploadResponse.parse({ file: await withFileAccess(workspaceId, file) }),
      );
    }
    // Inline model delivery needs a digest that pins the bytes. When the client
    // sent none, compute it from the stored object for every file small enough
    // to be inlined, so a plain REST upload behaves like an SDK upload.
    let computedSha256: string | undefined;
    if (!upload.file.sha256 && upload.file.sizeBytes <= MAX_INLINE_MODEL_ATTACHMENT_BYTES) {
      const bytes = await objectStorage.getFileBytes(upload.file);
      if (bytes.byteLength !== upload.file.sizeBytes) {
        const file = await rejectAndCleanObject(
          422,
          "uploaded object size does not match file metadata",
          "failed",
        );
        return c.json(
          CompleteFileUploadResponse.parse({ file: await withFileAccess(workspaceId, file) }),
        );
      }
      computedSha256 = createHash("sha256").update(bytes).digest("hex");
    }
    const file = await completeAndRecordUsage(computedSha256);
    return c.json(
      CompleteFileUploadResponse.parse({ file: await withFileAccess(workspaceId, file) }),
    );
  });

  app.get("/v1/workspaces/:workspaceId/files", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "files:read");
    const parsed = parseRequestQuery(
      FileListRequest,
      {
        ...c.req.query(),
        ...(c.req.query("limit") !== undefined ? { limit: Number(c.req.query("limit")) } : {}),
      },
      { status: 422, message: "Invalid file list request" },
    );
    c.header("cache-control", "private, no-store");
    // A caller that goes away (a closed tab, a timed-out agent tool call)
    // cancels the database read instead of leaving it running for nobody.
    const signal = c.req.raw.signal;
    let listed: Awaited<ReturnType<typeof listFilesForSubject>>;
    try {
      listed = await listFilesForSubject(db, {
        accountId: grant.accountId,
        workspaceId,
        subjectId: grant.subjectId,
        ...parsed,
        signal,
      });
    } catch (error) {
      // The client-gone convention (mcp/request-abort.ts): 499, empty body.
      if (signal.aborted) return c.body(null, 499 as never);
      if (error instanceof ZodError)
        throw new HTTPException(422, { message: "Invalid file cursor" });
      throw error;
    }
    return c.json(FileListResponse.parse(listed));
  });

  const readRequestedFile = async (
    c: Context,
    grant: Awaited<ReturnType<typeof requireAccessGrant>>,
  ) => {
    const fileId = c.req.param("fileId") ?? "";
    const sessionId = c.req.query("sessionId");
    if (sessionId) {
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(sessionId)) return null;
      return (await readSessionAttachmentFiles(deps, grant, sessionId, [fileId]))[0] ?? null;
    }
    return requireFileForSubject(db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      subjectId: grant.subjectId,
      fileId,
    }).catch(() => null);
  };

  app.get("/v1/workspaces/:workspaceId/files/:fileId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "files:read");
    const file = await readRequestedFile(c, grant).catch(() => null);
    if (!file) {
      throw new HTTPException(404, { message: "file not found" });
    }
    return c.json(FileAsset.parse(file));
  });

  /**
   * A file the caller cannot open: Only me for someone else (403, so a person
   * knows to ask its owner to share it, without learning whose it is or what
   * it is called), or not found at all (404, as before).
   */
  const artifactNotVisible = async (
    c: Context,
    grant: { accountId: string; workspaceId: string },
    artifactId: string,
  ): Promise<Response> =>
    (await isFilePrivateToAnother(db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      fileId: artifactId,
    }).catch(() => false))
      ? c.json(retainedArtifactUnavailable(artifactId, "private"), 403)
      : c.json(retainedArtifactUnavailable(artifactId, "deleted"), 404);

  // Who can open a file: Only me (its owner) or the workspace. Only its owner
  // changes it, like a Site's audience; the change is audited.
  app.put("/v1/workspaces/:workspaceId/files/:fileId/visibility", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "files:upload");
    const request = await parseRequestJson(c, UpdateFileVisibilityRequest);
    const { file } = await changeFileVisibility({
      db,
      settings: deps.settings,
      grant,
      workspace: await requireWorkspace(db, workspaceId),
      person: fileRequestAuthority.get(c.req.raw)?.person ?? null,
      fileId: retainedArtifactId(c.req.param("fileId")),
      visibility: request.visibility,
    });
    return c.json(
      UpdateFileVisibilityResponse.parse({ file: await withFileAccess(workspaceId, file) }),
    );
  });

  // Where an Only me file works besides the workspace that stores it and its
  // owner's Personal workspace. Only its owner changes it, from here.
  app.put("/v1/workspaces/:workspaceId/files/:fileId/reach", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "files:upload");
    const request = await parseRequestJson(c, UpdateFileReachRequest);
    const { file } = await changeFileReach({
      db,
      grant,
      workspace: await requireWorkspace(db, workspaceId),
      person: fileRequestAuthority.get(c.req.raw)?.person ?? null,
      fileId: retainedArtifactId(c.req.param("fileId")),
      reachWorkspaceIds: request.reachWorkspaceIds,
    });
    return c.json(UpdateFileReachResponse.parse({ file: await withFileAccess(workspaceId, file) }));
  });

  // Delete a published file for good, like Delete on a document: anyone who may
  // publish deletes a shared one, only its owner an Only me one, and someone
  // who can't see it gets the same answer as for a missing file. An agent
  // deletes one only as the person it acts for (an app action, a connection),
  // which arrives here as that person; its own token is refused.
  app.delete("/v1/workspaces/:workspaceId/files/:fileId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "artifacts:publish");
    const authority = fileRequestAuthority.get(c.req.raw);
    if (!authority || authority.agent)
      throw new HTTPException(403, { message: "Only a person can delete a file." });
    const result = await deletePublishedFile(db, {
      accountId: grant.accountId,
      workspaceId,
      fileId: retainedArtifactId(c.req.param("fileId")),
      actorSubjectId: authority.person,
      auditSubjectId: grant.subjectId,
    });
    switch (result.kind) {
      case "deleted":
        return c.json(DeleteFileResponse.parse({ deleted: true }));
      case "not_found":
        throw new HTTPException(404, { message: "file not found" });
      case "in_use":
        throw new ApiHttpError(409, {
          code: "conflict",
          message:
            "Something still uses this file, such as a chat it's attached to, a document or Knowledge, so it can't be deleted.",
          details: { code: "file_in_use" },
        });
      case "not_deletable":
        throw new ApiHttpError(409, {
          code: "conflict",
          message: "This file belongs to the chat that made it, so it can't be deleted on its own.",
          details: { code: "file_not_deletable" },
        });
      case "not_available":
        throw new ApiHttpError(409, {
          code: "conflict",
          message: "Files can't be deleted here until the next update of this installation.",
          details: { code: "file_deletion_not_available" },
        });
    }
  });

  app.get("/v1/workspaces/:workspaceId/artifacts/:artifactId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "files:read");
    const artifactId = retainedArtifactId(c.req.param("artifactId"));
    const artifact = await getWorkspaceArtifact(db, {
      accountId: grant.accountId,
      workspaceId,
      subjectId: await fileAuthoritySubjectIdForGrant(deps, grant),
      artifactId,
    });
    if (!artifact) return await artifactNotVisible(c, grant, artifactId);
    return c.json(artifact.metadata);
  });

  app.get("/v1/workspaces/:workspaceId/artifacts/:artifactId/content", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "files:read");
    const artifactId = retainedArtifactId(c.req.param("artifactId"));
    const artifact = await getWorkspaceArtifact(db, {
      accountId: grant.accountId,
      workspaceId,
      subjectId: await fileAuthoritySubjectIdForGrant(deps, grant),
      artifactId,
    });
    if (!artifact) return await artifactNotVisible(c, grant, artifactId);

    return await serveRetainedArtifactContent(
      c,
      objectStorage,
      artifactId,
      artifact.file,
      artifact.metadata,
    );
  });

  app.post("/v1/workspaces/:workspaceId/artifacts/:artifactId/playback-source", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "files:read");
    if (!objectStorage) {
      throw new HTTPException(503, { message: "object storage is not configured" });
    }
    const artifactId = retainedArtifactId(c.req.param("artifactId"));
    const retained = await getGeneratedVideoArtifact(db, workspaceId, artifactId);
    if (!retained || retained.artifact.deletedAt) {
      throw new HTTPException(404, { message: "generated video not found" });
    }
    if (retained.file.status !== "ready") {
      throw new HTTPException(409, { message: `generated video is ${retained.file.status}` });
    }
    const file = generatedVideoFileAsset(retained.file);
    const videoPresent = await retryWhileMissing(async () =>
      (await objectStorage.fileExists(file)) ? true : null,
    );
    if (!videoPresent) {
      throw new HTTPException(410, { message: "generated video bytes are unavailable" });
    }
    const signed = await objectStorage.createGetUrl({
      key: file.objectKey,
      ...userContentSignedGetUrlOptions(file.contentType, file.filename),
    });
    await recordAuditEvent(db, {
      accountId: grant.accountId,
      workspaceId,
      subjectId: grant.subjectId,
      action: "file.signed_url.issued",
      targetType: "retained_artifact",
      targetId: artifactId,
      metadata: {
        artifactId,
        kind: "video_playback",
        expiresAt: signed.expiresAt.toISOString(),
      },
    });
    return c.json(
      VideoArtifactPlaybackSource.parse({
        schemaVersion: 1,
        artifactId,
        url: signed.url,
        expiresAt: signed.expiresAt.toISOString(),
        contentType: "video/mp4",
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
        acceptRanges: "bytes",
      }),
    );
  });

  // These two retained-screenshot routes are registered before the session
  // route module, so its `/sessions/:sessionId/*` authorization middleware
  // does not cover them: every caller must pass the same core seam here
  // (private sessions, Slack ownership, and for an agent attempt the 0426
  // agent-access scope) so a known artifact id cannot read into a session the
  // caller may not read. A person who may not read the session gets the same
  // answer as for an artifact that does not exist.
  const sessionReadDenied = async (
    c: Context,
    grant: Awaited<ReturnType<typeof requireAccessGrant>>,
  ): Promise<boolean> => {
    try {
      await requireSessionAuthorization(deps, grant, {
        sessionId: c.req.param("sessionId") ?? "",
        operation: "session.read",
        surface: "http",
      });
      return false;
    } catch (error) {
      if (error instanceof SessionAuthorizationDeniedError) {
        if (grantHasAgentAttemptAuthority(grant)) {
          throw new HTTPException(404, { message: "session not found", cause: error });
        }
        return true;
      }
      if (error instanceof SessionAuthorizationUnavailableError) {
        throw new HTTPException(503, {
          message: "session authorization is unavailable",
          cause: error,
        });
      }
      throw error;
    }
  };

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/artifacts/:artifactId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "files:read");
    const denied = await sessionReadDenied(c, grant);
    const artifactId = retainedArtifactId(c.req.param("artifactId"));
    if (denied) return c.json(retainedArtifactUnavailable(artifactId, "deleted"), 404);
    const artifact = await getRetainedScreenshotArtifact(
      db,
      workspaceId,
      c.req.param("sessionId"),
      artifactId,
    );
    if (!artifact) {
      return c.json(retainedArtifactUnavailable(artifactId, "deleted"), 404);
    }
    return c.json(retainedScreenshotMetadata(artifact));
  });

  app.get(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/artifacts/:artifactId/content",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "files:read");
      const denied = await sessionReadDenied(c, grant);
      const artifactId = retainedArtifactId(c.req.param("artifactId"));
      if (denied) return c.json(retainedArtifactUnavailable(artifactId, "deleted"), 404);
      const artifact = await getRetainedScreenshotArtifact(
        db,
        workspaceId,
        c.req.param("sessionId"),
        artifactId,
      );
      if (!artifact) {
        return c.json(retainedArtifactUnavailable(artifactId, "deleted"), 404);
      }
      return await serveRetainedArtifactContent(
        c,
        objectStorage,
        artifactId,
        artifact.file,
        retainedScreenshotMetadata(artifact),
      );
    },
  );

  app.post("/v1/workspaces/:workspaceId/files/:fileId/download-url", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "files:read");
    if (!objectStorage) {
      throw new HTTPException(503, {
        message: "object storage is not configured",
      });
    }
    const file = await readRequestedFile(c, grant).catch(() => null);
    if (!file) {
      throw new HTTPException(404, { message: "file not found" });
    }
    if (file.status !== "ready") {
      throw new HTTPException(409, { message: `file is ${file.status}` });
    }
    const present = await retryWhileMissing(async () =>
      (await objectStorage.fileExists(file)) ? true : null,
    );
    if (!present) {
      throw new HTTPException(410, { message: "file bytes are unavailable" });
    }
    const signed = await objectStorage.createGetUrl({
      key: file.objectKey,
      ...userContentSignedGetUrlOptions(file.contentType, file.filename),
    });
    await recordAuditEvent(db, {
      accountId: grant.accountId,
      workspaceId,
      subjectId: grant.subjectId,
      action: "file.signed_url.issued",
      targetType: "workspace_file",
      targetId: file.id,
      metadata: {
        fileId: file.id,
        kind: "download",
        expiresAt: signed.expiresAt.toISOString(),
      },
    });
    return c.json(
      FileDownloadUrlResponse.parse({
        url: signed.url,
        expiresAt: signed.expiresAt.toISOString(),
      }),
    );
  });
}

async function serveRetainedArtifactContent(
  c: Context,
  objectStorage: ApiRouteDeps["objectStorage"],
  artifactId: string,
  file: RetainedFileArtifact["file"],
  metadata: RetainedArtifactMetadata,
) {
  if (!metadata.available) {
    return c.json(metadata, retainedArtifactUnavailableStatus(metadata.reason));
  }
  if (!objectStorage) {
    return c.json(retainedArtifactUnavailable(artifactId, "missing_storage"), 503);
  }

  const rangeHeader = c.req.header("range");
  const range = resolveRetainedOutputRange(
    rangeHeader,
    metadata.originalBytes,
    rangeHeader ? RETAINED_OUTPUT_MAX_PAGE_BYTES : RETAINED_OUTPUT_DEFAULT_PAGE_BYTES,
  );
  if (range.kind === "invalid") {
    return c.json(
      {
        message: "invalid retained artifact byte range",
        reason: range.reason,
        maxRangeBytes: RETAINED_OUTPUT_MAX_PAGE_BYTES,
      },
      400,
    );
  }
  if (range.kind === "unsatisfiable") {
    return c.json(
      {
        message: "retained artifact byte range is not satisfiable",
        reason: range.reason,
      },
      416,
      {
        "Accept-Ranges": "bytes",
        "Content-Range": range.contentRange,
        "Cache-Control": "private, no-store",
      },
    );
  }

  // Stored bytes and their content type are user- or agent-chosen; this origin
  // also serves the console, so the response is a sandboxed, non-embeddable
  // document and active markup downloads instead of rendering.
  const headers = {
    "Accept-Ranges": range.acceptRanges,
    "Cache-Control": "private, no-store",
    "Content-Length": String(range.length),
    "Content-Type": metadata.contentType,
    ...userContentResponseHeaders(metadata.contentType, file.filename),
    ...(range.contentRange ? { "Content-Range": range.contentRange } : {}),
  };
  if (range.kind === "empty") {
    const present = await retryWhileMissing(async () =>
      (await objectStorage.fileExists(file)) ? true : null,
    );
    if (!present) {
      return c.json(retainedArtifactUnavailable(artifactId, "missing_storage"), 410);
    }
    return c.body(null, 200, headers);
  }

  const bytes = await retryWhileMissing(async () =>
    objectStorage.getFileRange(file, {
      start: range.start,
      end: range.end,
    }),
  );
  if (!bytes) {
    return c.json(retainedArtifactUnavailable(artifactId, "missing_storage"), 410);
  }
  if (bytes.byteLength !== range.length) {
    throw new HTTPException(502, {
      message: "object storage returned an invalid byte range",
    });
  }
  return c.body(new Uint8Array(bytes), range.status, headers);
}

export function sanitizeFilename(filename: string): string {
  return sanitizeWorkspaceFilename(filename);
}

/** Keep the cleanup lease internal; clients only consume terminal upload states. */
function publicFileUploadStatus(status: string): string {
  return status === "cleanup_pending" ? "failed" : status;
}

function retainedArtifactId(value: string): string {
  const parsed = FileAsset.shape.id.safeParse(value);
  if (!parsed.success) {
    throw new HTTPException(404, { message: "artifact not found" });
  }
  return parsed.data;
}

function retainedArtifactUnavailable(
  artifactId: string,
  reason: RetainedOutputUnavailableReason,
): RetainedArtifactMetadata {
  return RetainedArtifactMetadataSchema.parse({
    available: false,
    artifactId,
    reason,
  });
}

function retainedArtifactMetadata(artifact: RetainedFileArtifact): RetainedArtifactMetadata {
  const reference = retainedArtifactReferenceFromFile(artifact.file);
  if (reference) return reference;

  const { file, uploadStatus, uploadExpiresAt } = artifact;
  if (file.status === "deleted") {
    return retainedArtifactUnavailable(file.id, "deleted");
  }
  if (
    file.status === "expired" ||
    uploadStatus === "expired" ||
    (uploadStatus === "pending" &&
      uploadExpiresAt !== null &&
      uploadExpiresAt.getTime() < Date.now())
  ) {
    return retainedArtifactUnavailable(file.id, "expired");
  }
  if (file.status === "failed" || uploadStatus === "failed" || uploadStatus === "cleanup_pending") {
    return retainedArtifactUnavailable(file.id, "failed");
  }
  if (file.status === "pending_upload" || uploadStatus === "pending") {
    return retainedArtifactUnavailable(file.id, "pending");
  }
  return retainedArtifactUnavailable(file.id, "unsupported");
}

async function getWorkspaceArtifact(
  db: ApiRouteDeps["db"],
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string | null;
    artifactId: string;
  },
): Promise<{ file: RetainedFileArtifact["file"]; metadata: RetainedArtifactMetadata } | null> {
  const generated = await getGeneratedImageArtifact(db, input.workspaceId, input.artifactId);
  if (generated) {
    return { file: generated.file, metadata: retainedGeneratedImageMetadata(generated) };
  }
  const generatedVideo = await getGeneratedVideoArtifact(db, input.workspaceId, input.artifactId);
  if (generatedVideo && !generatedVideo.artifact.deletedAt) {
    const file = generatedVideoFileAsset(generatedVideo.file);
    return {
      file,
      metadata: retainedGeneratedVideoMetadata({
        artifact: generatedVideo.artifact,
        file,
      }),
    };
  }
  const artifact = await getRetainedFileArtifact(db, input.workspaceId, input.artifactId);
  if (!artifact) return null;
  const [authorizedFile] = await getFilesForSubject(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    subjectId: input.subjectId,
    fileIds: [artifact.file.id],
  });
  if (!authorizedFile) return null;
  const authorizedArtifact = { ...artifact, file: authorizedFile };
  return {
    file: authorizedFile,
    metadata: retainedArtifactMetadata(authorizedArtifact),
  };
}

function generatedVideoFileAsset(
  file: NonNullable<Awaited<ReturnType<typeof getGeneratedVideoArtifact>>>["file"],
): RetainedFileArtifact["file"] {
  // The shared row mapper reads stored columns (an empty app-shot is null) the
  // way every other file response does.
  return FileAsset.parse(fileAssetFromRow(file));
}

function retainedGeneratedVideoMetadata(artifact: {
  artifact: GeneratedVideoArtifact;
  file: RetainedFileArtifact["file"];
}): RetainedArtifactMetadata {
  const reference = retainedGeneratedVideoReferenceFromFile({
    ...artifact.file,
    id: artifact.artifact.id,
    width: artifact.artifact.width,
    height: artifact.artifact.height,
    updatedAt: artifact.artifact.readyAt.toISOString(),
  });
  return reference ?? retainedArtifactUnavailable(artifact.artifact.id, "failed");
}

function retainedGeneratedImageMetadata(
  artifact: GeneratedImageArtifact,
): RetainedArtifactMetadata {
  if (artifact.status === "ready") {
    const reference = retainedGeneratedImageReferenceFromFile({
      ...artifact.file,
      width: artifact.width,
      height: artifact.height,
    });
    if (reference) return reference;
  }
  return retainedArtifactUnavailable(artifact.artifactId, "pending");
}

function retainedScreenshotMetadata(
  artifact: RetainedScreenshotArtifact,
): RetainedArtifactMetadata {
  // Recording excerpts expire only when the workspace keeps recording audio
  // for N days; otherwise they are kept until their chat is deleted.
  const expired =
    artifact.retentionExpiresAt !== null && artifact.retentionExpiresAt.getTime() <= Date.now();
  if (artifact.status === "ready" && artifact.sessionId && !expired) {
    const kind = retainedSessionMediaKindFromObjectKey(artifact.file.objectKey);
    if (!kind) return retainedArtifactUnavailable(artifact.artifactId, "invalid_content");
    const reference =
      kind === "recording_audio" || kind === "recording_frame"
        ? retainedRecordingExcerptReferenceFromFile({
            ...artifact.file,
            sessionId: artifact.sessionId,
            kind,
            dimensions:
              artifact.width !== null && artifact.height !== null
                ? { width: artifact.width, height: artifact.height }
                : null,
            expiresAt: artifact.retentionExpiresAt?.toISOString() ?? null,
          })
        : artifact.width !== null && artifact.height !== null && artifact.retentionExpiresAt
          ? retainedScreenshotReferenceFromFile({
              ...artifact.file,
              sessionId: artifact.sessionId,
              width: artifact.width,
              height: artifact.height,
              expiresAt: artifact.retentionExpiresAt.toISOString(),
              kind,
            })
          : null;
    if (reference) return reference;
  }
  if (artifact.status === "deleted") {
    return retainedArtifactUnavailable(artifact.artifactId, "deleted");
  }
  if (artifact.status === "expired" || expired) {
    return retainedArtifactUnavailable(artifact.artifactId, "expired");
  }
  if (artifact.status === "pending" || artifact.status === "reconciling") {
    return retainedArtifactUnavailable(artifact.artifactId, "pending");
  }
  return retainedArtifactUnavailable(artifact.artifactId, "failed");
}

function retainedArtifactUnavailableStatus(
  reason: RetainedOutputUnavailableReason,
): 403 | 404 | 409 | 410 | 422 {
  switch (reason) {
    case "private":
      return 403;
    case "deleted":
      return 404;
    case "expired":
    case "missing_storage":
      return 410;
    case "unsupported":
    case "not_retained":
    case "storage_write_failed":
    case "quota_exceeded":
    case "invalid_content":
    case "oversized":
      return 422;
    case "pending":
    case "failed":
      return 409;
  }
}
