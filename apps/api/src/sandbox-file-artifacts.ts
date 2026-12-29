import { createHash } from "node:crypto";
import { posix } from "node:path";

import {
  SANDBOX_FILE_ARTIFACT_INLINE_MAX_BYTES,
  SANDBOX_FILE_ARTIFACT_MAX_BYTES,
  SandboxFileArtifactReceipt,
  SandboxFileArtifactUploadProgress,
  retainedArtifactReferenceFromFile,
  type AccessGrant,
  type Session,
  type WorkspaceArtifactVisibility,
  type Workspace,
} from "@opengeni/contracts";
import {
  changeFileVisibility,
  fileAccessFor,
  fileOwnerContextForAccess,
  fileOwnerContextForAgent,
  hasPermission,
  recordWorkspaceUsage,
  requireLimit,
  resolveNewFileAudience,
  resolveRunOnMachine,
  type ApiRouteDeps,
  type AccessGrantAuthorization,
  type RunOnMachine,
} from "@opengeni/core";
import {
  completeFileUpload,
  getFile,
  getGeneratedVideoArtifact,
  getFileUpload,
  prepareGeneratedWorkspaceFile,
  recordFileUploadObjectPlan,
  recordFileUploadObjectUploaded,
  getSessionAuthorityProjection,
  getCodemodeCallExecutionSandboxId,
  readActiveSandbox,
  requireWorkspace,
  recordSandboxFilePublication,
  withSessionRlsActorContext,
  type LeaseSnapshot,
} from "@opengeni/db";
import {
  abortObjectUpload,
  completeObjectUpload,
  createObjectUpload,
  objectUploadRecord,
  objectStorageMaxObjectBytes,
  retryWhileMissing,
  signedUploadTarget,
  signedUploadTtlSeconds,
  type ObjectHead,
  type ObjectStorage,
  type ObjectUploadRecord,
} from "@opengeni/storage";
import { HTTPException } from "hono/http-exception";
import {
  isConnectedMachineAbsolutePath,
  isDirectFingerprint,
  relativeConnectedMachinePath,
  resolveConnectedMachinePath,
  WorkspaceTransferGoneError,
  type SandboxFilePathScope,
  type SandboxChannelAService,
} from "@opengeni/runtime/sandbox";

import { withChannelA, withChannelARead, withRunOnMachine } from "./sandbox/channel-a";
import {
  exactAgentAttemptClaims,
  sessionFleetContextForCaller,
} from "./sandbox/agent-fleet-context";
import { sanitizeFilename } from "./routes/files";

const FILE_READ_SENTINEL_BYTES = 1;
const UPLOAD_INTENT_TTL_MS = 60 * 60_000;
/** Signed addresses that fit in one message to a machine. */
const DIRECT_UPLOAD_MAX_PARTS = 300;
/** Covers the longest box upload (three hours at the 1 MB/s floor) plus margin. */
const SANDBOX_EXPORT_URL_TTL_SECONDS = 4 * 60 * 60;
/** How long a publish request that asked not to wait (respondAsync=true)
 * follows a large file's upload before it answers 202 with its progress. */
export const SANDBOX_FILE_PUBLISH_WAIT_MS = 45_000;
/** How long the publish tool follows a large file's upload before it returns
 * its progress: well inside a first-party tool call's four-minute limit,
 * leaving time to read and hash the file and to finish the upload. */
export const SANDBOX_FILE_PUBLISH_TOOL_WAIT_MS = 150_000;
const SANDBOX_ARTIFACT_ABSOLUTE_PATH_MAX_CHARS = 4_096;
const SANDBOX_ARTIFACT_SAFE_FILENAME_MAX_CHARS = 200;

/**
 * Which paths a publication may read. A caller that can run the session's
 * shell (the session's own agent, or someone allowed its terminal) publishes
 * any file that shell can read, so a file the agent wrote to a temp directory
 * needs no copy into the workspace first. Any other caller keeps the
 * workspace scope its file reads have.
 */
export function sandboxArtifactPathScope(
  grant: AccessGrant,
  sessionId: string,
): SandboxFilePathScope {
  return exactAgentAttemptClaims(grant)?.sessionId === sessionId ||
    hasPermission(grant.permissions, "terminal:attach", grant.permissionMode)
    ? "shell"
    : "workspace";
}

/**
 * The machine whose code made this call through Codemode, when it is not the
 * session's active sandbox: a `run_on` exec on another enrolled machine, whose
 * token names that machine. A path from that code means a file there. Null
 * for model calls, for code on the active sandbox and for every other caller,
 * whose paths resolve on the active sandbox as before. An unreachable machine
 * refuses with run_on's own reason rather than read the active sandbox's
 * file at the same path.
 */
export async function codemodeCallExecutionMachine(
  deps: ApiRouteDeps,
  input: { grant: AccessGrant; sessionId: string; codemodeOperationId: string | null },
): Promise<RunOnMachine | null> {
  if (!input.codemodeOperationId) return null;
  if (exactAgentAttemptClaims(input.grant)?.sessionId !== input.sessionId) return null;
  const sandboxId = await getCodemodeCallExecutionSandboxId(deps.db, {
    accountId: input.grant.accountId,
    workspaceId: input.grant.workspaceId,
    sessionId: input.sessionId,
    operationId: input.codemodeOperationId,
  });
  if (!sandboxId) return null;
  const active = await readActiveSandbox(deps.db, input.grant.workspaceId, input.sessionId);
  if (active?.activeSandboxId === sandboxId) return null;
  const resolved = await resolveRunOnMachine(
    deps,
    await sessionFleetContextForCaller(deps, input.grant, input.sessionId),
    sandboxId,
  );
  if (!resolved.ok) throw new HTTPException(409, { message: resolved.reason });
  return resolved.machine;
}

/**
 * Original bytes inherit the already-authorized source session's audience:
 * Only me in an Only me chat, else the workspace. An explicit `visibility`
 * wins on the owner's behalf. Republishing a file that already exists keeps
 * the audience its owner has given it unless a visibility is asked for.
 */
export async function publishSandboxFileArtifact(
  deps: ApiRouteDeps,
  input: {
    grant: AccessGrant;
    authorization?: AccessGrantAuthorization;
    session: Session;
    path: string;
    visibility?: WorkspaceArtifactVisibility | undefined;
    /** The machine the calling code runs on (see {@link codemodeCallExecutionMachine}). */
    executionMachine?: RunOnMachine | null | undefined;
    signal?: AbortSignal | undefined;
    /** Aborted when the agent's call was stopped, not just its connection to a
     * page: nobody follows the upload any more, so a machine ends it. */
    stopSignal?: AbortSignal | undefined;
    /**
     * Return the upload's progress if a large file is still uploading after
     * this long, instead of waiting for it. Publishing the same path again
     * follows the same upload. Omitted: wait however long it takes.
     */
    waitMs?: number | undefined;
  },
): Promise<SandboxFileArtifactReceipt | SandboxFileArtifactUploadProgress> {
  const actor = input.authorization
    ? await fileOwnerContextForAccess(deps, input.authorization, "files:upload")
    : input.grant.principalKind === "agent_attempt"
      ? await fileOwnerContextForAgent(deps, input.grant, "files:upload")
      : { subjectId: input.grant.subjectId, privateFileOwnerSubjectId: null };
  return withSessionRlsActorContext(actor, async () => {
    const [authority, workspace] = await Promise.all([
      getSessionAuthorityProjection(deps.db, input.grant.workspaceId, input.session.id),
      requireWorkspace(deps.db, input.grant.workspaceId),
    ]);
    if (!authority) throw new HTTPException(404, { message: "Source session is unavailable" });
    const personal = authority.visibility === "user_private" || authority.memoryScope === "user";
    const expectedOwner =
      authority.visibility === "user_private"
        ? authority.ownerSubjectId
        : authority.memoryScope === "user"
          ? authority.scopeSubjectId
          : actor.privateFileOwnerSubjectId;
    if (personal && (!expectedOwner || actor.privateFileOwnerSubjectId !== expectedOwner))
      throw new HTTPException(403, {
        message: "Personal file publication requires the session owner's authority",
      });
    // The person this publication acts for: the human caller, or the human
    // whose turn the agent is running. Keys and services act for nobody.
    const person =
      input.grant.principalKind === "agent_attempt"
        ? (actor.initiatingHumanSubjectId ?? null)
        : (actor.privateFileOwnerSubjectId ?? null);
    const audience = await resolveNewFileAudience({
      db: deps.db,
      settings: deps.settings,
      workspace,
      chatOwner: personal ? (expectedOwner ?? null) : null,
      person,
      requested: input.visibility,
    });
    return withSessionRlsActorContext(
      // Scoped as the file's owner so an existing copy is found whatever
      // audience the owner has since given it. It looks up only the copy this
      // publication names by its own content, so that also holds for an owner
      // who lost access to the workspace.
      {
        ...actor,
        privateFileOwnerSubjectId: audience.ownerSubjectId,
        privateFilesUnreadable: false,
      },
      () =>
        publishSandboxFileArtifactInScope(deps, {
          ...input,
          workspace,
          person,
          privateOwnerSubjectId: audience.privateOwnerSubjectId,
        }),
    );
  });
}

/** Who can open a file now, after an agent changed it for its owner. */
export type FileAccessReceipt = {
  type: "file_access";
  artifactId: string;
  filename: string;
  access: import("@opengeni/contracts").FileAccess;
};

/**
 * Change who can open a file the caller can already open (a published file,
 * generated image or video, download or upload), on the owner's behalf. An
 * agent acts for the person whose turn it runs and sees only what its chat's
 * own audience lets it see, so it can never reach another chat's private file.
 * Null when no such file has this id, so the caller can try a Site.
 */
export async function changeWorkspaceFileVisibility(
  deps: ApiRouteDeps,
  input: {
    grant: AccessGrant;
    artifactId: string;
    visibility: WorkspaceArtifactVisibility;
  },
): Promise<FileAccessReceipt | null> {
  const actor =
    input.grant.principalKind === "agent_attempt"
      ? await fileOwnerContextForAgent(deps, input.grant, "files:upload")
      : { subjectId: input.grant.subjectId, privateFileOwnerSubjectId: null };
  return withSessionRlsActorContext(actor, async () => {
    const workspace = await requireWorkspace(deps.db, input.grant.workspaceId);
    const fileId =
      (await getFile(deps.db, input.grant.workspaceId, input.artifactId))?.id ??
      (await getGeneratedVideoArtifact(deps.db, input.grant.workspaceId, input.artifactId))?.file
        .id;
    if (!fileId) return null;
    const { file } = await changeFileVisibility({
      db: deps.db,
      settings: deps.settings,
      grant: input.grant,
      workspace,
      person: actor.initiatingHumanSubjectId ?? null,
      fileId,
      visibility: input.visibility,
    });
    return {
      type: "file_access",
      artifactId: input.artifactId,
      filename: file.filename,
      access: await fileAccessFor(deps.db, { workspace, file }),
    };
  });
}

async function publishSandboxFileArtifactInScope(
  deps: ApiRouteDeps,
  input: {
    grant: AccessGrant;
    authorization?: AccessGrantAuthorization;
    session: Session;
    path: string;
    visibility?: WorkspaceArtifactVisibility | undefined;
    executionMachine?: RunOnMachine | null | undefined;
    workspace: Workspace;
    person: string | null;
    privateOwnerSubjectId: string | null;
    signal?: AbortSignal | undefined;
    stopSignal?: AbortSignal | undefined;
    waitMs?: number | undefined;
  },
): Promise<SandboxFileArtifactReceipt | SandboxFileArtifactUploadProgress> {
  // A caller that asked not to wait gets progress this long after it called,
  // reading and hashing the file included.
  const waitDeadline = input.waitMs === undefined ? null : Date.now() + input.waitMs;
  if (!deps.settings.sandboxOwnershipEnabled) {
    throw new HTTPException(404, {
      message: "sandbox ownership is not enabled for this deployment",
    });
  }
  const storage = deps.objectStorage;
  if (!storage) {
    throw new HTTPException(503, { message: "object storage is not configured" });
  }
  if (!storage.headObject) {
    throw new HTTPException(503, {
      message: "object storage cannot verify immutable artifact files",
    });
  }

  const maxReadBytes = Math.min(
    SANDBOX_FILE_ARTIFACT_INLINE_MAX_BYTES,
    storage.maxSinglePutSizeBytes,
  );
  // A large file is uploaded from where it lives in parts, so only the
  // backend's own per-object maximum applies.
  const maxArtifactBytes = Math.min(
    SANDBOX_FILE_ARTIFACT_MAX_BYTES,
    objectStorageMaxObjectBytes(storage),
  );
  if (maxReadBytes < 1) {
    throw new HTTPException(503, { message: "object storage cannot accept artifact files" });
  }
  const readLimit = Math.min(25 * 1024 * 1024, maxReadBytes + FILE_READ_SENTINEL_BYTES);
  const pathScope = sandboxArtifactPathScope(input.grant, input.session.id);
  const channelServices = {
    db: deps.db,
    settings: deps.settings,
    bus: deps.bus,
    objectStorage: storage,
    ...(deps.observability ? { observability: deps.observability } : {}),
  };
  const channelContext = {
    accountId: input.grant.accountId,
    workspaceId: input.grant.workspaceId,
    session: input.session,
    subjectId: input.grant.subjectId,
    grant: input.grant,
    ...(input.signal ? { waitSignal: input.signal } : {}),
    operation: "artifact.publish" as const,
  };
  // A file the calling code made on its own run_on machine is read and
  // uploaded there; every other path resolves on the session's sandbox.
  type FileHandle = { service: SandboxChannelAService; lease: LeaseSnapshot | null };
  const executionMachine = input.executionMachine ?? null;
  const onSandbox = <T>(readOnly: boolean, fn: (handle: FileHandle) => Promise<T>): Promise<T> =>
    executionMachine
      ? withRunOnMachine(channelServices, channelContext, executionMachine, fn)
      : readOnly
        ? withChannelARead(channelServices, channelContext, fn)
        : withChannelA(channelServices, channelContext, fn);
  // Remove a transfer's finished jobs once its file is durable. Best effort:
  // a job left behind is removed by the next publish of the path, or once
  // its file changes, and only costs a few bytes in the box.
  const finishSandboxExport = (transferKey: string, fingerprint: string) =>
    onSandbox(false, ({ service }) =>
      service.finishWorkspaceFileExport(transferKey, fingerprint),
    ).catch(() => undefined);
  const remainingWaitMs = () =>
    waitDeadline !== null ? { waitMs: Math.max(0, waitDeadline - Date.now()) } : {};
  // Small files come through the API in one read. A larger file is hashed
  // where it lives and uploaded from there straight to object storage, so its
  // bytes never cross the control plane. A machine that uploads by itself does
  // so for every file: its read only finds the file.
  const located = await onSandbox(true, async ({ service }) => {
    const limit = (await service.uploadsFilesDirectly()) ? 1 : readLimit;
    const small = await readSandboxArtifactFile(service, input.path, limit, pathScope);
    if (!small.read.truncated && small.read.sizeBytes <= maxReadBytes) {
      return { ...small, content: sandboxArtifactBytes(small.read) };
    }
    return { ...small, content: null };
  });
  const { path, sandboxPath } = located;
  const filename = posix.basename(path);
  let content:
    | ReturnType<typeof sandboxArtifactBytes>
    | {
        kind: "box";
        sizeBytes: number;
        sha256: string;
        fingerprint: string;
        transferKey: string;
      };
  if (located.content) {
    content = located.content;
  } else {
    const transferKey = sandboxExportTransferKey({
      workspaceId: input.grant.workspaceId,
      sessionId: input.session.id,
      machineId: executionMachine?.sandbox.id ?? null,
      pathScope,
      path,
    });
    const step = await onSandbox(false, async ({ service }) => {
      // An upload of this file that runs (or finished and is not yet
      // durable) is followed without reading the file again: it records
      // what it uploads.
      const running = await service.peekWorkspaceFileExport(transferKey, { path, pathScope });
      if (running) {
        const { sizeBytes, sha256, fingerprint } = running;
        return { state: "completed" as const, digest: { path, sizeBytes, sha256, fingerprint } };
      }
      // The digest is a job in the box too: a call that finds it reading
      // joins it, and one that outlasts its wait returns the read's progress.
      return await service.beginWorkspaceFileDigest(
        { transferKey, path },
        { pathScope, ...remainingWaitMs(), stopSignal: input.stopSignal },
      );
    });
    if (step.state === "running") {
      return SandboxFileArtifactUploadProgress.parse({
        type: "sandbox_file_upload",
        state: "reading",
        sandboxPath,
        filename,
        sizeBytes: Math.max(step.sizeBytes ?? 0, step.transferredBytes),
        transferredBytes: step.transferredBytes,
        retryAfterMs: SANDBOX_EXPORT_PROGRESS_RETRY_MS,
      });
    }
    content = {
      kind: "box",
      sizeBytes: step.digest.sizeBytes,
      sha256: step.digest.sha256,
      fingerprint: step.digest.fingerprint,
      transferKey,
    };
  }
  if (content.sizeBytes > maxArtifactBytes) {
    throw new HTTPException(413, {
      message: `sandbox file exceeds the ${maxArtifactBytes}-byte artifact publication limit`,
    });
  }
  if (content.sizeBytes === 0) {
    throw new HTTPException(422, { message: "sandbox artifact file is empty" });
  }
  const sizeBytes = content.sizeBytes;
  const sha256 = content.sha256;

  if (filename.length > 1_024) {
    throw new HTTPException(422, { message: "sandbox artifact filename is too long" });
  }
  const safeFilename = sandboxArtifactSafeFilename(filename);
  const contentType = sandboxFileContentType(filename);
  // An earlier publication of these contents whose upload never finished stays
  // failed for good once its cleanup runs, so publishing them again takes the
  // next identity. Every request derives the same one.
  let publishAttempt = 0;
  let identity: ReturnType<typeof sandboxArtifactIdentity>;
  let file: Awaited<ReturnType<typeof getFile>>;
  for (; ; publishAttempt += 1) {
    identity = sandboxArtifactIdentity({
      workspaceId: input.grant.workspaceId,
      sessionId: input.session.id,
      path,
      sha256,
      attempt: publishAttempt,
    });
    file = await getFile(deps.db, input.grant.workspaceId, identity.fileId);
    if (!file || file.status === "pending_upload" || file.status === "ready") break;
  }
  const objectKey = `workspaces/${input.grant.workspaceId}/files/${identity.fileId}/sandbox/${safeFilename}`;
  let newlyPrepared = false;

  if (!file) {
    await requireLimit(deps, {
      accountId: input.grant.accountId,
      workspaceId: input.grant.workspaceId,
      action: "file:upload",
      quantity: sizeBytes,
    });
    const prepared = await prepareGeneratedWorkspaceFile(deps.db, {
      accountId: input.grant.accountId,
      workspaceId: input.grant.workspaceId,
      fileId: identity.fileId,
      uploadId: identity.uploadId,
      filename,
      safeFilename,
      contentType,
      sizeBytes,
      sha256,
      bucket: storage.bucket,
      objectKey,
      privateOwnerSubjectId: input.privateOwnerSubjectId,
      expiresAt: new Date(
        Date.now() +
          (content.kind === "box"
            ? signedUploadTtlSeconds(sizeBytes, SANDBOX_EXPORT_URL_TTL_SECONDS) * 1_000
            : UPLOAD_INTENT_TTL_MS),
      ),
    });
    file = prepared.file;
    newlyPrepared = prepared.created;
  }

  assertSandboxArtifactFile(file, {
    filename,
    safeFilename,
    contentType,
    sizeBytes,
    sha256,
    bucket: storage.bucket,
    objectKey,
  });
  if (file.status !== "ready" && content.kind === "box") {
    // The box uploads the file itself, as a job that outlives this request:
    // publishing the same file again follows it instead of starting another.
    // Its finished job stays in the box until the upload is durable here, so
    // every request that joins it meanwhile reads the same result.
    const box = content;
    const target = file;
    // The box may still hold the finished job of an earlier attempt, which
    // uploaded to that attempt's object, so a later one runs its own job.
    const exportKey = sandboxExportAttemptKey(box.transferKey, publishAttempt);
    const uploadRow = () => getFileUpload(deps.db, input.grant.workspaceId, identity.uploadId);
    let ready: typeof file | null = null;
    let uploadedPlan: ObjectUploadRecord | null | undefined;
    const recorded = await uploadRow();
    if (recorded?.objectUploadedAt) {
      // An earlier request saw the whole upload land but did not finish
      // making it durable: finish that, without uploading again.
      uploadedPlan = recorded.objectUpload ?? null;
    } else {
      let uploaded: Awaited<ReturnType<SandboxChannelAService["beginWorkspaceFileExport"]>>;
      try {
        uploaded = await onSandbox(false, async ({ service, lease }) =>
          service.beginWorkspaceFileExport(
            {
              transferKey: exportKey,
              path,
              sizeBytes,
              sha256,
              fingerprint: box.fingerprint,
              // Only a new upload asks for a target. Always upload again: an
              // object left by an earlier attempt whose file changed mid-upload
              // carries this digest's metadata but not its bytes.
              upload: async () => {
                const earlier = await uploadRow();
                // Another request finished this upload and removed its job
                // between our checks: its parts are complete, so keep them.
                if (earlier?.objectUploadedAt) throw new SandboxObjectAlreadyUploaded();
                // Parts an earlier attempt left may hold other bytes; discard
                // them so the fresh upload starts clean. Leftovers only cost
                // storage until the bucket's own cleanup, so a failure here
                // does not stop the upload.
                await abortObjectUpload(
                  storage,
                  target.objectKey,
                  earlier?.objectUpload ?? null,
                ).catch(() => undefined);
                // A Connected Machine reaches storage on its public endpoint;
                // a leased managed sandbox uses the sandbox-facing one.
                const upload = await createObjectUpload(storage, {
                  key: target.objectKey,
                  contentType: target.contentType,
                  sha256,
                  sizeBytes,
                  expiresInSeconds: signedUploadTtlSeconds(
                    sizeBytes,
                    SANDBOX_EXPORT_URL_TTL_SECONDS,
                  ),
                  audience: lease ? "sandbox" : "public",
                  allowMultipart: true,
                  // A machine that uploads by itself sends what the signature
                  // asks for, and gets all addresses in one message.
                  ...(isDirectFingerprint(box.fingerprint)
                    ? { verifySha256: true, maxSignedParts: DIRECT_UPLOAD_MAX_PARTS }
                    : {}),
                });
                await recordFileUploadObjectPlan(deps.db, {
                  workspaceId: input.grant.workspaceId,
                  uploadId: identity.uploadId,
                  objectUpload: objectUploadRecord(upload),
                });
                return signedUploadTarget(upload);
              },
            },
            { pathScope, ...remainingWaitMs(), stopSignal: input.stopSignal },
          ),
        );
      } catch (error) {
        if (!(error instanceof SandboxObjectAlreadyUploaded)) {
          if (!(error instanceof WorkspaceTransferGoneError)) throw error;
        }
        // The job is gone. Before reporting that nothing was saved, check
        // whether another request made this upload durable (or saw all of
        // it land) and removed the job.
        const now = await getFile(deps.db, input.grant.workspaceId, identity.fileId);
        const row = await uploadRow();
        if (now?.status === "ready") ready = now;
        else if (row?.objectUploadedAt) uploadedPlan = row.objectUpload ?? null;
        else throw error;
        uploaded = { state: "completed", digest: { path, sizeBytes, sha256 } };
      }
      if (uploaded.state === "running") {
        return SandboxFileArtifactUploadProgress.parse({
          type: "sandbox_file_upload",
          state: "uploading",
          sandboxPath,
          filename,
          sizeBytes,
          transferredBytes: uploaded.transferredBytes,
          retryAfterMs: SANDBOX_EXPORT_PROGRESS_RETRY_MS,
        });
      }
      if (!ready && uploadedPlan === undefined) {
        // The plan the upload was started with, whichever request started
        // it. Recorded as uploaded first, so a request arriving while this
        // one finishes never discards the complete parts.
        uploadedPlan = (await uploadRow())?.objectUpload ?? null;
        await recordFileUploadObjectUploaded(deps.db, {
          workspaceId: input.grant.workspaceId,
          uploadId: identity.uploadId,
          objectUpload: uploadedPlan,
        });
      }
    }
    if (ready) {
      file = ready;
    } else {
      await completeObjectUpload(storage, {
        key: target.objectKey,
        contentType: target.contentType,
        sha256,
        sizeBytes,
        upload: uploadedPlan ?? null,
      });
      await assertVisibleSandboxArtifact(storage, target);
      file = await completeFileUpload(deps.db, input.grant.workspaceId, identity.uploadId);
    }
    await finishSandboxExport(box.transferKey, box.fingerprint);
    if (exportKey !== box.transferKey) await finishSandboxExport(exportKey, box.fingerprint);
  } else if (file.status !== "ready" && content.kind === "bytes") {
    const existingObject = await storage.headObject(file.objectKey);
    if (existingObject) {
      assertStoredSandboxArtifact(existingObject, file);
    } else {
      const put = {
        key: file.objectKey,
        contentType: file.contentType,
        body: content.bytes,
        sha256,
      };
      if (storage.putObjectIfAbsent) {
        const created = await storage.putObjectIfAbsent(put);
        if (!created) await assertVisibleSandboxArtifact(storage, file);
      } else {
        await storage.putObject(put);
      }
    }
    file = await completeFileUpload(deps.db, input.grant.workspaceId, identity.uploadId);
  } else {
    await assertVisibleSandboxArtifact(storage, file);
    // A file already published needs no upload; drop the digest (and any
    // finished upload job) this request kept in the box.
    if (content.kind === "box") await finishSandboxExport(content.transferKey, content.fingerprint);
  }

  await recordWorkspaceUsage(deps, {
    accountId: input.grant.accountId,
    workspaceId: input.grant.workspaceId,
    subjectId: input.grant.subjectId,
    eventType: "file.uploaded",
    quantity: file.sizeBytes,
    unit: "byte",
    sourceResourceType: "file",
    sourceResourceId: file.id,
    idempotencyKey: `file.uploaded:${input.grant.workspaceId}:${file.id}`,
  });

  const artifact = retainedArtifactReferenceFromFile(file, "file");
  if (!artifact) {
    throw new HTTPException(502, { message: "published sandbox artifact is not ready" });
  }
  await recordSandboxFilePublication(deps.db, {
    accountId: input.grant.accountId,
    workspaceId: input.grant.workspaceId,
    fileId: file.id,
    sourceSessionId: input.session.id,
  });
  if (!newlyPrepared && input.visibility) {
    file = (
      await changeFileVisibility({
        db: deps.db,
        settings: deps.settings,
        grant: input.grant,
        workspace: input.workspace,
        person: input.person,
        fileId: file.id,
        visibility: input.visibility,
      })
    ).file;
  }
  return SandboxFileArtifactReceipt.parse({
    type: "sandbox_file",
    sandboxPath,
    filename,
    artifact,
    access: await fileAccessFor(deps.db, { workspace: input.workspace, file }),
  });
}

function sandboxArtifactBytes(read: { encoding: string; content: string; sizeBytes: number }): {
  kind: "bytes";
  bytes: Buffer;
  sizeBytes: number;
  sha256: string;
} {
  if (read.encoding !== "base64") {
    throw new HTTPException(502, { message: "sandbox returned an invalid binary file response" });
  }
  const bytes = Buffer.from(read.content, "base64");
  if (bytes.byteLength !== read.sizeBytes) {
    throw new HTTPException(502, { message: "sandbox returned an invalid file length" });
  }
  return {
    kind: "bytes",
    bytes,
    sizeBytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

/** Use the root captured by the same fenced Channel-A service that reads bytes,
 * not the session's placement-home label or a caller-supplied root. A
 * shell-scoped read takes any path the session's shell can read. */
export async function readSandboxArtifactFile(
  service: Pick<SandboxChannelAService, "capabilities" | "fsRead">,
  value: string,
  maxBytes: number,
  pathScope: SandboxFilePathScope = "workspace",
) {
  const root = service.capabilities().FileSystem.root;
  const path = sandboxArtifactPath(value, root, pathScope);
  const sandboxPath = resolveConnectedMachinePath(root, path);
  const read = await service.fsRead({ path, encoding: "base64", maxBytes }, { pathScope });
  return { path, sandboxPath, read };
}

/**
 * The path that names a publication: relative to the workspace root for a file
 * inside it (so its artifact identity is the same whichever way it is named),
 * else the absolute path, which only a shell-scoped publication may use. The
 * root is only the base for relative paths.
 */
export function sandboxArtifactPath(
  value: string,
  workspaceRoot = "/workspace",
  pathScope: SandboxFilePathScope = "workspace",
): string {
  let path = value.trim();
  if (path.startsWith("sandbox:")) {
    path = path.slice("sandbox:".length);
  }
  if (!path || /[\\/]$/.test(path)) {
    throw new HTTPException(400, { message: "sandbox artifact path must name a file" });
  }
  let absolute: string;
  let relative: string | null;
  try {
    if (!isConnectedMachineAbsolutePath(workspaceRoot)) throw new Error("Missing workspace root");
    absolute = resolveConnectedMachinePath(workspaceRoot, path);
    relative = relativeConnectedMachinePath(workspaceRoot, absolute);
  } catch {
    throw new HTTPException(400, {
      message: "sandbox artifact path is invalid for this workspace",
    });
  }
  if (!relative && pathScope !== "shell") {
    throw new HTTPException(400, {
      // Say which root: on a connected machine the file may exist outside it,
      // and copying it in is the way forward.
      message: `sandbox artifact path must name a file inside this session's workspace root ${workspaceRoot}; ${path} is outside it, so copy the file into the workspace first and use that path`,
    });
  }
  if (absolute.length > SANDBOX_ARTIFACT_ABSOLUTE_PATH_MAX_CHARS) {
    throw new HTTPException(400, { message: "sandbox artifact path is too long" });
  }
  return relative || absolute;
}

export function sandboxArtifactSafeFilename(filename: string): string {
  return sanitizeFilename(filename).slice(0, SANDBOX_ARTIFACT_SAFE_FILENAME_MAX_CHARS);
}

export function sandboxFileContentType(filename: string): string {
  const extension = posix.extname(filename).toLowerCase();
  return (
    {
      ".csv": "text/csv",
      ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ".gz": "application/gzip",
      ".html": "text/html",
      ".htm": "text/html",
      ".jpeg": "image/jpeg",
      ".jpg": "image/jpeg",
      ".json": "application/json",
      ".md": "text/markdown",
      ".mp4": "video/mp4",
      ".webm": "video/webm",
      ".ogv": "video/ogg",
      ".mp3": "audio/mpeg",
      ".m4a": "audio/mp4",
      ".ogg": "audio/ogg",
      ".wav": "audio/wav",
      ".flac": "audio/flac",
      ".pdf": "application/pdf",
      ".png": "image/png",
      ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      ".tar": "application/x-tar",
      ".txt": "text/plain",
      ".webp": "image/webp",
      ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      ".zip": "application/zip",
    }[extension] ?? "application/octet-stream"
  );
}

export function sandboxArtifactIdentity(input: {
  workspaceId: string;
  sessionId: string;
  path: string;
  sha256: string;
  /** How many earlier publications of these contents failed for good. */
  attempt?: number;
}): { fileId: string; uploadId: string } {
  const hash = createHash("sha256")
    // Newly classified media must not collide with old binary-typed publications.
    // Preserve the v1 identity for every previously supported format.
    .update(
      /^(audio|video)\//.test(sandboxFileContentType(input.path))
        ? "opengeni-sandbox-media-artifact-v1\0"
        : "opengeni-sandbox-file-artifact-v1\0",
    )
    .update(input.workspaceId)
    .update("\0")
    .update(input.sessionId)
    .update("\0")
    .update(input.path)
    .update("\0")
    .update(input.sha256);
  if (input.attempt) hash.update(`\0attempt:${input.attempt}`);
  const digest = hash.digest("hex");
  return {
    fileId: uuidFromDigest(digest, 0),
    uploadId: uuidFromDigest(digest, 16),
  };
}

/** How soon a caller that did not wait should look at an upload again. */
const SANDBOX_EXPORT_PROGRESS_RETRY_MS = 2_000;

/** Raised inside a new upload's target request when another request has
 * already seen the whole upload land, so its complete parts are kept and
 * made durable instead of discarded for a fresh upload. */
class SandboxObjectAlreadyUploaded extends Error {
  constructor() {
    super("the sandbox file's upload already finished");
    this.name = "SandboxObjectAlreadyUploaded";
  }
}

/**
 * The upload job for one file where it lives: a file's path in a session's
 * sandbox (or on the run_on machine the calling code used). Contents are not
 * part of it, so a repeated publication finds a running upload before hashing
 * the file; the job records which contents it uploads.
 */
function sandboxExportTransferKey(input: {
  workspaceId: string;
  sessionId: string;
  machineId: string | null;
  pathScope: string;
  path: string;
}): string {
  const digest = createHash("sha256")
    .update("opengeni-sandbox-file-export-v1\0")
    .update(input.workspaceId)
    .update("\0")
    .update(input.sessionId)
    .update("\0")
    .update(input.machineId ?? "")
    .update("\0")
    .update(input.pathScope)
    .update("\0")
    .update(input.path)
    .digest("hex");
  return uuidFromDigest(digest, 0);
}

/** The upload job of a later publication attempt; the first keeps the file's own key. */
function sandboxExportAttemptKey(transferKey: string, attempt: number): string {
  if (attempt === 0) return transferKey;
  const digest = createHash("sha256")
    .update("opengeni-sandbox-file-export-attempt-v1\0")
    .update(transferKey)
    .update(`\0${attempt}`)
    .digest("hex");
  return uuidFromDigest(digest, 0);
}

function uuidFromDigest(digest: string, startByte: number): string {
  const bytes = Buffer.from(digest, "hex").subarray(startByte, startByte + 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function assertSandboxArtifactFile(
  file: NonNullable<Awaited<ReturnType<typeof getFile>>>,
  expected: {
    filename: string;
    safeFilename: string;
    contentType: string;
    sizeBytes: number;
    sha256: string;
    bucket: string;
    objectKey: string;
  },
): void {
  if (
    !["pending_upload", "ready"].includes(file.status) ||
    file.filename !== expected.filename ||
    file.safeFilename !== expected.safeFilename ||
    file.contentType !== expected.contentType ||
    file.sizeBytes !== expected.sizeBytes ||
    file.sha256 !== expected.sha256 ||
    file.bucket !== expected.bucket ||
    file.objectKey !== expected.objectKey
  ) {
    throw new HTTPException(409, { message: "sandbox artifact identity is unavailable" });
  }
}

async function assertVisibleSandboxArtifact(
  storage: ObjectStorage,
  file: NonNullable<Awaited<ReturnType<typeof getFile>>>,
): Promise<void> {
  const head = await retryWhileMissing(async () => await storage.headObject!(file.objectKey));
  assertStoredSandboxArtifact(head, file);
}

function assertStoredSandboxArtifact(
  head: ObjectHead | null,
  file: NonNullable<Awaited<ReturnType<typeof getFile>>>,
): void {
  if (
    !head ||
    head.ContentLength !== file.sizeBytes ||
    head.ContentType !== file.contentType ||
    (file.sha256 !== null && head.Metadata?.sha256 !== file.sha256) ||
    typeof head.VersionToken !== "string" ||
    head.VersionToken.length < 1
  ) {
    throw new HTTPException(502, { message: "sandbox artifact failed storage verification" });
  }
}
