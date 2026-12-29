import {
  type AccessGrant,
  BrowserDownload,
  type BrowserDownload as BrowserDownloadValue,
  BrowserDownloadListResponse,
  BrowserDownloadSaveProgress,
  BrowserDownloadSaveRequest,
  BrowserDownloadSaveResponse,
  BrowserRecordingSaveProgress,
  BrowserRecordingSaveRequest,
  BrowserRecordingSaveResponse,
  BrowserRecordingStartRequest,
  BrowserRecordingSummary,
  browserDownloadNotSaveable,
  type FileAsset,
  type RecordingVisibility,
} from "@opengeni/contracts";
import {
  callerHasLimitedCredential,
  type ApiRouteDeps,
  recordWorkspaceUsage,
  requireAccessGrant,
  requireLimit,
  withBrowserDownloadFileOwner,
} from "@opengeni/core";
import {
  BrowserSessionNotFoundError,
  BrowserSessionStateError,
  InteractionResourceStateError,
  browserDownloadDestinationPathSha256,
  browserRecordingBundleObjectKey,
  completeBrowserDownloadSave,
  completeFileUpload,
  dispatchBrowserDownloadSave,
  findBrowserDownloadSave,
  findBrowserRecording,
  findRunningBrowserDownloadSave,
  getBrowserDownloadPrivateOwner,
  getBrowserRecordingVideo,
  getBrowserSessionControlRecord,
  getFileUpload,
  getRetainedBrowserDownload,
  getSessionAuthorityProjection,
  listRetainedBrowserDownloads,
  prepareBrowserDownloadSave,
  recordFileUploadObjectPlan,
  settleBrowserDownloadSaveFromImport,
} from "@opengeni/db";
import { BrowserControlProtocolError } from "@opengeni/runtime/sandbox";
import {
  ObjectTooLargeError,
  ObjectUploadIncompleteError,
  type ObjectUploadRecord,
  type SignedObjectUpload,
  completeObjectUpload,
  createObjectUpload,
  objectStorageMaxObjectBytes,
  objectUploadRecord,
  retryWhileMissing,
  signedUploadTarget,
} from "@opengeni/storage";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { createHash, randomUUID } from "node:crypto";
import {
  BROWSER_RECORDING_SAVE_RETRY_AFTER_MS,
  BROWSER_RECORDING_SAVE_WAIT_MS,
  browserRecordingFailureStatus,
  browserRecordingOwner,
  readyBrowserRecordingOutputs,
  stageBrowserRecordingBundle,
} from "../../browser-recording-save";
import { ApiHttpError } from "../../http/api-error";
import { publishSandboxFileArtifact } from "../../sandbox-file-artifacts";
import { withChannelA } from "../../sandbox/channel-a";
import { sanitizeFilename } from "../files";
import type { ActiveBrowserControllers } from "./active-controllers";
import { browserRouteError } from "./errors";
import type { BrowserPlacements } from "./placements";
import {
  BROWSER_WORKSPACE_FILE_AUTHORITY_TTL_SECONDS,
  authorizeSourceSession,
  isTerminalOperation,
  optionalBoundedInteger,
  parseJsonBody,
  requireSourceSession,
  requireUuidParam,
  signedUrlAudienceForPlacement,
} from "./requests";

/** How long one leg of a browser download save step (the export from the
 * browser, then the import into the workspace) waits before answering. */
const BROWSER_DOWNLOAD_SAVE_LEG_WAIT_MS = 45_000;

/** The longest a save step waits in total (both legs), and its default. */
const BROWSER_DOWNLOAD_SAVE_STEP_WAIT_MS = 2 * BROWSER_DOWNLOAD_SAVE_LEG_WAIT_MS;

export function registerBrowserDownloadRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  placements: BrowserPlacements,
  controllers: ActiveBrowserControllers,
): void {
  const { channelServices, browserRoutePreamble } = placements;
  const { withActiveBrowserController } = controllers;
  app.get(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/downloads",
    async (context) => {
      const { workspaceId, grant, browserSessionId } = await browserRoutePreamble(
        context,
        "sessions:read",
      );
      const retained = await retainedDownloadsFor(grant, workspaceId, browserSessionId);
      if (retained.notRunning) {
        if (retained.downloads.length === 0) {
          throw browserRouteError(
            new BrowserSessionStateError("BrowserSession is not active", {
              rejectionReason: "browser_session_not_active",
            }),
          );
        }
        return context.json(
          BrowserDownloadListResponse.parse({
            browserSessionId,
            controllerGeneration: retained.downloads.at(-1)!.download.controllerGeneration,
            downloads: retained.downloads.map((entry) => entry.download),
          }),
        );
      }
      const result = await withActiveBrowserController(
        context,
        grant,
        workspaceId,
        browserSessionId,
        "session.read",
        "browser.read",
        async ({ sessionClient }) => await sessionClient.listDownloads(),
      );
      // Downloads kept from before an earlier suspension stay listed after
      // the browser resumed; the running controller only knows its own.
      const live = new Set(result.downloads.map((download) => download.id));
      const earlier = retained.downloads
        .map((entry) => entry.download)
        .filter((download) => !live.has(download.id));
      return context.json(
        BrowserDownloadListResponse.parse({
          ...result,
          downloads: [...earlier, ...result.downloads],
        }),
      );
    },
  );

  app.get(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/downloads/:downloadId",
    async (context) => {
      const { workspaceId, grant, browserSessionId } = await browserRoutePreamble(
        context,
        "sessions:read",
      );
      const downloadId = requireUuidParam(context, "downloadId");
      const retained = await retainedDownloadsFor(grant, workspaceId, browserSessionId, downloadId);
      const kept = retained.downloads[0];
      if (kept && (retained.notRunning || kept.download.status === "completed")) {
        return context.json(BrowserDownload.parse(kept.download));
      }
      if (retained.notRunning) {
        throw browserRouteError(
          new BrowserSessionStateError("BrowserSession is not active", {
            rejectionReason: "browser_session_not_active",
          }),
        );
      }
      const result = await withActiveBrowserController(
        context,
        grant,
        workspaceId,
        browserSessionId,
        "session.read",
        "browser.read",
        async ({ sessionClient }) => await sessionClient.download(downloadId),
      );
      return context.json(BrowserDownload.parse(result));
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/downloads/:downloadId/save",
    async (context) => {
      const workspaceId = context.req.param("workspaceId") ?? "";
      const grant = await requireAccessGrant(context, deps, workspaceId, "sessions:control");
      await requireAccessGrant(context, deps, workspaceId, "files:upload");
      const browserSessionId = requireUuidParam(context, "browserSessionId");
      const downloadId = requireUuidParam(context, "downloadId");
      const request = await parseJsonBody(context, BrowserDownloadSaveRequest);
      // Existing raw HTTP callers keep the final-only response contract.
      const respondAsync = context.req.query("respondAsync") === "true";
      // A caller that follows saves in steps (the agent's tool) may ask to
      // join a save of the same request still running under another
      // operation id; the responses then name that operation.
      const joinRunning = respondAsync && context.req.query("joinRunning") === "true";
      // How long this step may wait on the save, in total, before it answers
      // with progress (respondAsync only): the export leg waits at most 45
      // seconds of it, and the import leg what remains, so a caller with a
      // time limit of its own gets an answer within it.
      const stepWaitMs = respondAsync
        ? (optionalBoundedInteger(
            context.req.query("waitMs"),
            0,
            BROWSER_DOWNLOAD_SAVE_STEP_WAIT_MS,
          ) ?? BROWSER_DOWNLOAD_SAVE_STEP_WAIT_MS)
        : BROWSER_DOWNLOAD_SAVE_STEP_WAIT_MS;
      const stepDeadline = Date.now() + stepWaitMs;
      const legWaitMs = () =>
        Math.max(0, Math.min(BROWSER_DOWNLOAD_SAVE_LEG_WAIT_MS, stepDeadline - Date.now()));
      const objectStorage = deps.objectStorage;
      const identity = {
        accountId: grant.accountId,
        workspaceId,
        actorSubjectId: grant.subjectId,
        browserSessionId,
        downloadId,
        request: { ...request },
      };
      const follow = (save: { operationId: string }) => {
        identity.request.operationId = save.operationId;
      };

      try {
        // A private chat's downloads are files private to its owner: once the
        // chat is authorized, read and write them as that owner.
        const ownerRecord = await getBrowserSessionControlRecord(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          browserSessionId,
        });
        await authorizeSourceSession(deps, grant, ownerRecord.sourceSessionId, "session.control");
        const owner = await getBrowserDownloadPrivateOwner(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          browserSessionId,
          sourceSessionId: ownerRecord.sourceSessionId,
        });
        return await withBrowserDownloadFileOwner(owner, async () => {
          let save = await findBrowserDownloadSave(deps.db, identity);
          if (!save && joinRunning) {
            save = await findRunningBrowserDownloadSave(deps.db, identity);
            if (save) follow(save);
          }
          if (save?.response) {
            return context.json(BrowserDownloadSaveResponse.parse(save.response), 200);
          }
          if (!objectStorage) {
            throw new HTTPException(503, { message: "object storage is not configured" });
          }
          if (save && isTerminalOperation(save.state)) {
            throw new InteractionResourceStateError(
              `Browser download save is ${save.state.replace("_", " ")}`,
            );
          }

          if (!save) {
            // A download kept as a workspace file before its browser stopped
            // running is saved from that file, wherever the task runs now.
            const kept = await getRetainedBrowserDownload(deps.db, {
              accountId: grant.accountId,
              workspaceId,
              browserSessionId,
              downloadId,
            });
            if (kept) {
              const keptRecord = await getBrowserSessionControlRecord(deps.db, {
                accountId: grant.accountId,
                workspaceId,
                browserSessionId,
              });
              await authorizeSourceSession(
                deps,
                grant,
                keptRecord.sourceSessionId,
                "session.control",
              );
              save = await prepareBrowserDownloadSave(deps.db, {
                ...identity,
                sourceSessionId: keptRecord.sourceSessionId,
                download: kept.download,
                fileId: kept.fileId,
                safeFilename: kept.safeFilename,
                contentType: kept.contentType,
                bucket: objectStorage.bucket,
                objectKey: kept.objectKey,
                uploadExpiresAt: new Date(
                  Date.now() + BROWSER_WORKSPACE_FILE_AUTHORITY_TTL_SECONDS * 1_000,
                ),
                retained: { fileId: kept.fileId, uploadId: kept.uploadId },
                joinRunning,
              });
              follow(save);
            }
          }
          if (!save) {
            const source = await withActiveBrowserController(
              context,
              grant,
              workspaceId,
              browserSessionId,
              "session.control",
              "browser.read",
              async ({ sessionClient, record }) => {
                const download = await sessionClient.download(downloadId);
                if (download.status !== "completed" || !download.sha256) {
                  const refusal = browserDownloadNotSaveable(download);
                  throw new ApiHttpError(409, { code: "conflict", ...refusal });
                }
                return { download, sourceSessionId: record.sourceSessionId };
              },
            );
            const fileId = randomUUID();
            const safeFilename = sanitizeFilename(source.download.filename);
            save = await prepareBrowserDownloadSave(deps.db, {
              ...identity,
              sourceSessionId: source.sourceSessionId,
              download: source.download,
              fileId,
              safeFilename,
              contentType: "application/octet-stream",
              bucket: objectStorage.bucket,
              objectKey: `workspaces/${workspaceId}/files/${fileId}/original/${safeFilename}`,
              uploadExpiresAt: new Date(
                Date.now() + BROWSER_WORKSPACE_FILE_AUTHORITY_TTL_SECONDS * 1_000,
              ),
              joinRunning,
            });
            follow(save);
          }

          if (save.download.receivedBytes > objectStorageMaxObjectBytes(objectStorage)) {
            throw new HTTPException(413, {
              message: `the download is larger than this storage accepts per file (${objectStorageMaxObjectBytes(objectStorage)} bytes)`,
            });
          }
          await requireLimit(deps, {
            accountId: grant.accountId,
            workspaceId,
            action: "file:upload",
            quantity: save.download.receivedBytes,
          });

          let upload = await getFileUpload(deps.db, workspaceId, save.uploadId);
          if (
            !upload ||
            upload.file.id !== save.fileId ||
            upload.file.objectKey !== save.objectKey
          ) {
            throw new InteractionResourceStateError(
              "Browser download file authority is unavailable",
            );
          }
          const controllerRecord = await getBrowserSessionControlRecord(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            browserSessionId,
          });
          if (upload.status === "pending") {
            if (save.state !== "prepared") {
              throw new InteractionResourceStateError(
                "Browser download save was dispatched before its bytes were published",
              );
            }
            const pendingSave = save;
            const pendingUpload = upload;
            const dispatchedExport = await withActiveBrowserController(
              context,
              grant,
              workspaceId,
              browserSessionId,
              "session.control",
              "browser.control",
              async ({ sessionClient, record, binding }) => {
                if (
                  record.sourceSessionId !== pendingSave.sourceSessionId ||
                  binding.controllerGeneration !== pendingSave.controllerGeneration
                ) {
                  throw new InteractionResourceStateError(
                    "Browser download belongs to a stale controller",
                  );
                }
                const current = await sessionClient.downloadForUpload(downloadId);
                assertBrowserDownloadSaveSource(current.download, pendingSave.download);
                // In parts above the multipart threshold, for a controller
                // that says it uploads parts: each part is retried on its
                // own, and the object may exceed one PUT's limit. An older
                // controller gets one PUT, as before.
                const put = await createBrowserExportUpload(objectStorage, {
                  key: pendingSave.objectKey,
                  contentType: pendingSave.contentType,
                  sha256: pendingSave.download.sha256,
                  sizeBytes: pendingSave.download.receivedBytes,
                  expiresInSeconds: BROWSER_WORKSPACE_FILE_AUTHORITY_TTL_SECONDS,
                  audience: signedUrlAudienceForPlacement(controllerRecord.session.placement),
                  uploadParts: current.uploadParts,
                  resume: pendingUpload.objectUpload,
                });
                const objectUpload = objectUploadRecord(put);
                await recordFileUploadObjectPlan(deps.db, {
                  workspaceId,
                  uploadId: pendingUpload.id,
                  objectUpload,
                });
                pendingUpload.objectUpload = objectUpload;
                const prepared = await prepareBrowserDownloadSave(deps.db, {
                  ...identity,
                  sourceSessionId: pendingSave.sourceSessionId,
                  download: pendingSave.download,
                  fileId: pendingSave.fileId,
                  safeFilename: pendingSave.safeFilename,
                  contentType: pendingSave.contentType,
                  bucket: pendingUpload.file.bucket,
                  objectKey: pendingSave.objectKey,
                  uploadExpiresAt: put.expiresAt,
                });
                const exportRequest = {
                  operationId: identity.request.operationId,
                  downloadId,
                  upload: signedUploadTarget(put),
                };
                if (respondAsync) {
                  const status = await sessionClient.uploadDownload(
                    { ...exportRequest, waitMs: legWaitMs() },
                    { progress: true },
                  );
                  if (status) {
                    return {
                      prepared,
                      receipt: status.receipt,
                      uploadedBytes: status.uploadedBytes,
                    };
                  }
                }
                return {
                  prepared,
                  receipt: await sessionClient.exportDownload(downloadId, exportRequest),
                  uploadedBytes: undefined,
                };
              },
            );
            save = dispatchedExport.prepared;
            const receipt = dispatchedExport.receipt;
            if (!receipt) {
              return context.json(
                BrowserDownloadSaveProgress.parse({
                  state: "uploading",
                  operationId: identity.request.operationId,
                  downloadId,
                  retryAfterMs: 2_000,
                  ...(dispatchedExport.uploadedBytes !== undefined
                    ? {
                        transferredBytes: dispatchedExport.uploadedBytes,
                        sizeBytes: save.download.receivedBytes,
                      }
                    : {}),
                }),
                202,
              );
            }
            if (
              receipt.sizeBytes !== save.download.receivedBytes ||
              receipt.sha256 !== save.download.sha256
            ) {
              throw new BrowserControlProtocolError(
                "browser controller returned another download export",
              );
            }
            upload = await finalizeBrowserDownloadFile(
              deps,
              grant,
              workspaceId,
              pendingSave.uploadId,
            );
          } else if (upload.status === "completed" && upload.file.status === "ready") {
            await recordBrowserDownloadFileUsage(deps, grant, workspaceId, upload.file);
          } else {
            throw new InteractionResourceStateError(
              `Browser download file upload is ${upload.status.replace("_", " ")}`,
            );
          }

          if (upload.file.status !== "ready") {
            throw new InteractionResourceStateError("Browser download file is not ready");
          }
          const sourceSession = await requireSourceSession(deps, workspaceId, save.sourceSessionId);
          // The task's current placement imports the file: a Connected Machine
          // the task moved to reads a public URL even when the browser ran in
          // a sandbox.
          const signSource = async () => {
            const signed = await objectStorage.createGetUrl({
              key: upload.file.objectKey,
              expiresInSeconds: BROWSER_WORKSPACE_FILE_AUTHORITY_TTL_SECONDS,
              audience: sourceSession.activeSandboxId
                ? "public"
                : signedUrlAudienceForPlacement(controllerRecord.session.placement),
            });
            return { url: signed.url, expiresAt: signed.expiresAt.toISOString() };
          };
          const source = await signSource();
          await authorizeSourceSession(deps, grant, save.sourceSessionId, "session.control");
          const dispatched = await dispatchBrowserDownloadSave(deps.db, identity);
          const imported = await withChannelA(
            channelServices,
            {
              accountId: grant.accountId,
              workspaceId,
              session: sourceSession,
              subjectId: grant.subjectId,
              grant,
              waitSignal: context.req.raw.signal,
              operation: "browser.download.save",
            },
            async ({ service }) => {
              const importRequest = {
                operationId: identity.request.operationId,
                destinationPath: save.destinationPath,
                overwrite: save.overwrite,
                // The sandbox downloads as a job keyed by the operation; the
                // replacement authority it started with is the one it uses,
                // so a later save that only follows it needs none.
                mayReplaceExisting: save.overwrite && dispatched.dispatchedNow,
                // Missing folders on the relative destination are created; the
                // import still confines every existing ancestor to the workspace.
                createParents: true,
                sizeBytes: save.download.receivedBytes,
                sha256: save.download.sha256!,
                source: { ...source, renew: signSource },
              };
              // The import is a job in the sandbox, followed in bounded steps;
              // a caller that asked not to wait gets its progress after one.
              // The job puts the file in place itself and keeps its receipt
              // until this save is recorded from it; a job already gone may
              // have been recorded by the reconciler, which the save row
              // tells before the destination is checked again.
              for (;;) {
                const step = await service.beginWorkspaceFileImport(importRequest, {
                  // A caller without respondAsync keeps the legacy loop:
                  // it follows the import in 45-second legs and holds the
                  // channel's lease until the import ends.
                  waitMs: respondAsync ? legWaitMs() : BROWSER_DOWNLOAD_SAVE_LEG_WAIT_MS,
                  keepResult: true,
                  alreadySaved: async () =>
                    (await findBrowserDownloadSave(deps.db, identity))?.state === "completed",
                });
                if (step.state === "completed") {
                  // Recorded exactly as the reconciler records an import
                  // nobody read.
                  const settled = await settleBrowserDownloadSaveFromImport(deps.db, {
                    workspaceId,
                    operationId: identity.request.operationId,
                    receipt: {
                      destinationPathSha256: browserDownloadDestinationPathSha256(
                        step.receipt.destinationPath,
                      ),
                      sizeBytes: step.receipt.sizeBytes,
                      sha256: step.receipt.sha256,
                    },
                  });
                  // Its result is recorded: the finished job may go.
                  await service
                    .finishWorkspaceFileImport(identity.request.operationId)
                    .catch(() => undefined);
                  return { settled };
                }
                if (respondAsync) return step;
              }
            },
          );
          if ("state" in imported) {
            return context.json(
              BrowserDownloadSaveProgress.parse({
                state: "importing",
                operationId: identity.request.operationId,
                downloadId,
                retryAfterMs: 2_000,
                transferredBytes: imported.transferredBytes,
                sizeBytes: imported.sizeBytes,
              }),
              202,
            );
          }
          const { settled } = imported;
          if (settled.kind === "mismatch") {
            throw new InteractionResourceStateError(
              "Browser download workspace import outcome is unknown",
            );
          }
          // A save no longer dispatched (it failed meanwhile) keeps that
          // state; this reports it like any other read of the save.
          const response =
            settled.kind === "completed"
              ? settled.response
              : await completeBrowserDownloadSave(deps.db, identity);
          return context.json(
            BrowserDownloadSaveResponse.parse(response),
            response.replayed ? 200 : 201,
          );
        });
      } catch (error) {
        throw browserRouteError(error);
      }
    },
  );

  /** Downloads kept as workspace files for this browser, and whether no
   * controller runs it now (so only kept downloads can be read). */
  async function retainedDownloadsFor(
    grant: AccessGrant,
    workspaceId: string,
    browserSessionId: string,
    downloadId?: string,
  ) {
    const record = await getBrowserSessionControlRecord(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      browserSessionId,
    }).catch((error: unknown) => {
      // Only the missing browser is this route's own answer; a database fault
      // keeps the central mapping.
      throw error instanceof BrowserSessionNotFoundError ? browserRouteError(error) : error;
    });
    const notRunning = record.session.lifecycle !== "active" || !record.session.controller;
    // Kept downloads may be private to the chat's owner: authorize the chat
    // before reading them as that owner, running or not.
    await authorizeSourceSession(deps, grant, record.sourceSessionId, "session.read");
    const scope = { accountId: grant.accountId, workspaceId, browserSessionId };
    // A private chat's kept downloads are files private to its owner.
    const owner = await getBrowserDownloadPrivateOwner(deps.db, {
      ...scope,
      sourceSessionId: record.sourceSessionId,
    });
    const downloads = await withBrowserDownloadFileOwner(owner, async () =>
      downloadId
        ? [await getRetainedBrowserDownload(deps.db, { ...scope, downloadId })].filter(
            (entry) => entry !== null,
          )
        : await listRetainedBrowserDownloads(deps.db, scope),
    );
    return { notRunning, downloads };
  }
}

export function registerBrowserRecordingRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  placements: BrowserPlacements,
  controllers: ActiveBrowserControllers,
): void {
  const { channelServices, browserRoutePreamble } = placements;
  const { withActiveBrowserController } = controllers;
  app.post(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/recordings",
    async (context) => {
      const { workspaceId, grant, browserSessionId } = await browserRoutePreamble(
        context,
        "sessions:control",
      );
      const request = await parseJsonBody(context, BrowserRecordingStartRequest);
      const result = await withActiveBrowserController(
        context,
        grant,
        workspaceId,
        browserSessionId,
        "session.control",
        "browser.control",
        async ({ sessionClient }) => await sessionClient.startRecording(request.targetId),
      );
      return context.json(BrowserRecordingSummary.parse(result), 201);
    },
  );

  app.get(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/recordings/:recordingId",
    async (context) => {
      const { workspaceId, grant, browserSessionId } = await browserRoutePreamble(
        context,
        "sessions:read",
      );
      const recordingId = requireUuidParam(context, "recordingId");
      const result = await withActiveBrowserController(
        context,
        grant,
        workspaceId,
        browserSessionId,
        "session.read",
        "browser.read",
        async ({ sessionClient }) => await sessionClient.recording(recordingId),
      );
      return context.json(BrowserRecordingSummary.parse(result));
    },
  );

  /** Stops a recording and saves it in the source session's workspace as an
   * MP4 plus its action log, then publishes the MP4 so it plays in the chat.
   * The browser host only uploads its frame bundle. That makes it a
   * recording, and the worker encodes its video, so no browser host and no
   * API request needs a video encoder. While the bundle is still uploading
   * over a slow link, or its video is being made or not yet readable from
   * storage, this answers 202 with `retryAfterMs`; repeating the request
   * with the same operationId joins that work instead of starting it again. */
  app.post(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/recordings/:recordingId/save",
    async (context) => {
      const workspaceId = context.req.param("workspaceId") ?? "";
      const grant = await requireAccessGrant(context, deps, workspaceId, "sessions:control");
      await requireAccessGrant(context, deps, workspaceId, "files:upload");
      const browserSessionId = requireUuidParam(context, "browserSessionId");
      const recordingId = requireUuidParam(context, "recordingId");
      const request = await parseJsonBody(context, BrowserRecordingSaveRequest);
      const objectStorage = deps.objectStorage;
      if (!objectStorage) {
        throw new HTTPException(503, { message: "object storage is not configured" });
      }
      const startVideo = deps.workflowClient.startBrowserRecordingVideo;
      if (!startVideo) {
        throw new HTTPException(503, { message: "browser recording videos are not available" });
      }
      // A bundle no save comes back for is deleted on a durable deadline;
      // without that, the save waits for the whole upload instead.
      const scheduleDeletion = deps.workflowClient.scheduleTransientObjectDeletion;
      try {
        const staged = await withActiveBrowserController(
          context,
          grant,
          workspaceId,
          browserSessionId,
          "session.control",
          "browser.control",
          async ({ sessionClient, record }) => {
            const sourceSessionId = record.sourceSessionId;
            const authorization = await authorizeSourceSession(
              deps,
              grant,
              sourceSessionId,
              "session.control",
            );
            const owner = browserRecordingOwner({
              authorization,
              grantSubjectId: grant.subjectId,
              chat: await getSessionAuthorityProjection(deps.db, workspaceId, sourceSessionId),
            });
            const existing = await findBrowserRecording(deps.db, {
              workspaceId,
              subjectId: owner.subjectId,
              recordingId,
            });
            if (existing) {
              return {
                sourceSessionId,
                owner,
                existing,
                recording: await sessionClient.stopRecording(recordingId),
                bundle: null,
              };
            }
            return {
              sourceSessionId,
              owner,
              existing: null,
              ...(await stageBrowserRecordingBundle({
                sessionClient,
                objectStorage,
                recordingId,
                bundleKey: ({ sha256 }) =>
                  browserRecordingBundleObjectKey({ workspaceId, recordingId, sha256 }),
                audience: signedUrlAudienceForPlacement(record.session.placement),
                uploadTtlSeconds: BROWSER_WORKSPACE_FILE_AUTHORITY_TTL_SECONDS,
                scheduleDeletion:
                  scheduleDeletion &&
                  (async (objectKeys, deleteAfter) =>
                    await scheduleDeletion({ workspaceId, objectKeys, deleteAfter })),
              })),
            };
          },
        );
        const { recording, sourceSessionId, existing } = staged;
        const progress = (state: "uploading" | "encoding" | "saving") =>
          context.json(
            BrowserRecordingSaveProgress.parse({
              state,
              recording,
              retryAfterMs: BROWSER_RECORDING_SAVE_RETRY_AFTER_MS,
            }),
            202,
          );
        const makeVideo = async (
          ownerSubjectId: string,
          visibility: RecordingVisibility,
          bundle: { sizeBytes: number; sha256: string },
        ) => {
          // Starting it again while it runs, or after it finished, does nothing.
          await startVideo({
            accountId: grant.accountId,
            workspaceId,
            recordingId,
            ownerSubjectId,
            visibility,
            startedAt: recording.startedAt,
            durationMilliseconds: recording.durationMs,
            bundle: { byteLength: bundle.sizeBytes, sha256: bundle.sha256 },
            ...((await callerHasLimitedCredential(deps.db, grant))
              ? { limitedCredential: true }
              : {}),
          });
        };
        if (!existing) {
          if (!staged.bundle) return progress("uploading");
          await makeVideo(staged.owner.subjectId, staged.owner.visibility, staged.bundle);
          return progress("encoding");
        }
        if (existing.recording.state === "processing") {
          // Should its workflow have been lost, this starts it again.
          if (recording.bundle) {
            await makeVideo(
              existing.recording.ownerSubjectId,
              existing.recording.visibility,
              recording.bundle,
            );
          }
          return progress("encoding");
        }
        if (existing.recording.state === "failed") {
          throw new HTTPException(browserRecordingFailureStatus(existing.recording.errorCode), {
            message: existing.errorMessage ?? "the recording could not be encoded",
          });
        }
        const actor = {
          workspaceId,
          subjectId: existing.recording.ownerSubjectId,
          recordingId,
        };
        const video =
          existing.recording.state === "ready"
            ? await getBrowserRecordingVideo(deps.db, actor)
            : null;
        if (!video) return progress("encoding");
        // Storage that replicates in the background can miss the worker's
        // fresh writes for a while; until it shows both, keep answering 202.
        const readable = await readyBrowserRecordingOutputs({
          objectStorage,
          videoKey: video.objectKey,
          actionLogKey: video.actionLogObjectKey,
          readyForMs: video.readyForMilliseconds,
          signal: context.req.raw.signal,
        });
        if (!readable) return progress("encoding");
        const actionLog = { bytes: readable.actionLog };
        await authorizeSourceSession(deps, grant, sourceSessionId, "session.control");
        const sourceSession = await requireSourceSession(deps, workspaceId, sourceSessionId);
        const videoPath =
          request.destinationPath ?? defaultBrowserRecordingPath(recording.startedAt);
        const actionLogPath = `${videoPath.replace(/\.[^./]*$/u, "")}.actions.json`;
        const outputs = [
          {
            name: "video.mp4",
            path: videoPath,
            key: video.objectKey,
            sizeBytes: video.bytes,
            sha256: video.sha256,
          },
          {
            name: "actions.json",
            path: actionLogPath,
            key: video.actionLogObjectKey,
            sizeBytes: actionLog.bytes.byteLength,
            sha256: createHash("sha256").update(actionLog.bytes).digest("hex"),
          },
        ];
        await requireLimit(deps, {
          accountId: grant.accountId,
          workspaceId,
          action: "file:upload",
          quantity: outputs.reduce((total, output) => total + output.sizeBytes, 0),
        });
        // The sandbox downloads each output, and then uploads the video as an
        // artifact, as jobs that outlive this request: one that is still
        // moving after this request's share of time answers 202, and the
        // next save follows it.
        const saveDeadline = Date.now() + BROWSER_RECORDING_SAVE_WAIT_MS;
        const remainingMs = () => Math.max(0, saveDeadline - Date.now());
        const placed = await withChannelA(
          channelServices,
          {
            accountId: grant.accountId,
            workspaceId,
            session: sourceSession,
            subjectId: grant.subjectId,
            grant,
            waitSignal: context.req.raw.signal,
            operation: "browser.recording.save",
          },
          async ({ service, lease }) => {
            for (const output of outputs) {
              // A Connected Machine reaches storage on its public endpoint; a
              // leased managed sandbox uses the sandbox-facing one.
              const get = await objectStorage.createGetUrl({
                key: output.key,
                expiresInSeconds: BROWSER_WORKSPACE_FILE_AUTHORITY_TTL_SECONDS,
                audience: lease ? "sandbox" : "public",
              });
              const step = await service.beginWorkspaceFileImport(
                {
                  operationId: derivedOperationId(request.operationId, output.name),
                  destinationPath: output.path,
                  overwrite: false,
                  mayReplaceExisting: false,
                  createParents: true,
                  sizeBytes: output.sizeBytes,
                  sha256: output.sha256,
                  source: { url: get.url, expiresAt: get.expiresAt.toISOString() },
                },
                { waitMs: remainingMs() },
              );
              if (step.state === "running") return false;
              if (step.receipt.sha256 !== output.sha256) {
                throw new InteractionResourceStateError(
                  "Browser recording workspace import outcome is unknown",
                );
              }
            }
            return true;
          },
        );
        if (!placed) return progress("saving");
        const published = await publishSandboxFileArtifact(deps, {
          grant,
          session: sourceSession,
          path: videoPath,
          signal: context.req.raw.signal,
          waitMs: remainingMs(),
        });
        if (published.type !== "sandbox_file") return progress("saving");
        return context.json(
          BrowserRecordingSaveResponse.parse({
            recording,
            video: {
              path: videoPath,
              artifactId: published.artifact.artifactId,
              sizeBytes: video.bytes,
              durationMs: video.durationMilliseconds,
              width: video.width,
              height: video.height,
              frameCount: video.frameCount,
            },
            actionLogPath,
          }),
          201,
        );
      } catch (error) {
        throw browserRouteError(error);
      }
    },
  );
}

function assertBrowserDownloadSaveSource(
  current: BrowserDownloadValue,
  expected: BrowserDownloadValue,
): void {
  if (
    current.id !== expected.id ||
    current.browserSessionId !== expected.browserSessionId ||
    current.controllerGeneration !== expected.controllerGeneration ||
    current.status !== "completed" ||
    current.version !== expected.version ||
    current.filename !== expected.filename ||
    current.receivedBytes !== expected.receivedBytes ||
    current.totalBytes !== expected.totalBytes ||
    current.sha256 !== expected.sha256
  ) {
    throw new InteractionResourceStateError("Browser download changed before it was saved");
  }
}

/** Plan the upload a controller makes of one object it holds: parts when the
 * backend needs or prefers them and the controller uploads parts, else one
 * PUT. Only the backend's own limits refuse a file. */
export async function createBrowserExportUpload(
  objectStorage: NonNullable<ApiRouteDeps["objectStorage"]>,
  args: {
    key: string;
    contentType: string;
    sha256: string | null;
    sizeBytes: number;
    expiresInSeconds: number;
    audience: "public" | "sandbox";
    /** The controller said it uploads signed parts. */
    uploadParts: boolean;
    resume?: ObjectUploadRecord | null;
  },
): Promise<SignedObjectUpload> {
  try {
    return await createObjectUpload(objectStorage, {
      key: args.key,
      contentType: args.contentType,
      ...(args.sha256 ? { sha256: args.sha256 } : {}),
      sizeBytes: args.sizeBytes,
      expiresInSeconds: args.expiresInSeconds,
      audience: args.audience,
      allowMultipart: args.uploadParts,
      ...(args.resume ? { resume: args.resume } : {}),
    });
  } catch (error) {
    if (error instanceof ObjectTooLargeError) {
      throw new HTTPException(413, {
        message:
          error.reason === "single_put_limit"
            ? `the download is larger than one upload request to this storage accepts (${error.maxBytes} bytes), and this browser's controller is too old to upload it in parts`
            : `the download is larger than this storage accepts per file (${error.maxBytes} bytes)`,
      });
    }
    throw error;
  }
}

async function finalizeBrowserDownloadFile(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  workspaceId: string,
  uploadId: string,
): Promise<NonNullable<Awaited<ReturnType<typeof getFileUpload>>>> {
  const objectStorage = deps.objectStorage;
  if (!objectStorage) throw new HTTPException(503, { message: "object storage is not configured" });
  let upload = await getFileUpload(deps.db, workspaceId, uploadId);
  if (!upload) throw new InteractionResourceStateError("Browser download file upload is absent");
  if (upload.status === "completed" && upload.file.status === "ready") {
    await recordBrowserDownloadFileUsage(deps, grant, workspaceId, upload.file);
    return upload;
  }
  if (upload.status !== "pending") {
    throw new InteractionResourceStateError(
      `Browser download file upload is ${upload.status.replace("_", " ")}`,
    );
  }
  if (upload.expiresAt.getTime() <= Date.now()) {
    throw new InteractionResourceStateError("Browser download file upload authority expired");
  }
  const pendingFile = upload.file;
  try {
    await completeObjectUpload(objectStorage, {
      key: pendingFile.objectKey,
      contentType: pendingFile.contentType,
      sha256: pendingFile.sha256,
      sizeBytes: pendingFile.sizeBytes,
      upload: upload.objectUpload,
    });
  } catch (error) {
    if (error instanceof ObjectUploadIncompleteError) {
      throw new HTTPException(503, {
        message: `the browser download did not finish uploading: ${error.reason}`,
      });
    }
    throw error;
  }
  const head = await retryWhileMissing(async () => {
    if (!(await objectStorage.fileExists(pendingFile))) return null;
    return await objectStorage.headFile(pendingFile);
  });
  if (!head) {
    throw new HTTPException(503, { message: "browser download object is not available" });
  }
  if (
    Number(head.ContentLength ?? -1) !== upload.file.sizeBytes ||
    (head.ContentType !== undefined && head.ContentType !== upload.file.contentType) ||
    (upload.file.sha256 !== null && head.Metadata?.sha256 !== upload.file.sha256)
  ) {
    throw new HTTPException(502, { message: "browser download object failed verification" });
  }
  let file: FileAsset;
  try {
    file = await completeFileUpload(deps.db, workspaceId, upload.id);
  } catch (error) {
    const current = await getFileUpload(deps.db, workspaceId, upload.id);
    if (current?.status !== "completed" || current.file.status !== "ready") throw error;
    upload = current;
    file = current.file;
  }
  await recordBrowserDownloadFileUsage(deps, grant, workspaceId, file);
  return { ...upload, status: "completed", file };
}

async function recordBrowserDownloadFileUsage(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  workspaceId: string,
  file: FileAsset,
): Promise<void> {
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
}

/** Where a saved recording goes when the agent names no path. */
function defaultBrowserRecordingPath(startedAt: string): string {
  return `recordings/browser-${startedAt.replace(/\.\d+Z$/u, "Z").replace(/[:]/gu, "-")}.mp4`;
}

/** One stable operation id per file a recording save imports, so a retried
 * save replays each import instead of writing it twice. */
function derivedOperationId(operationId: string, name: string): string {
  const bytes = createHash("sha256")
    .update(`opengeni-browser-recording-import-v1\0${operationId}\0${name}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
