import { abortableReadRetryDelay } from "../read-retry";
import type {
  AcknowledgeStreamRequest,
  AcknowledgeStreamResponse,
  AttachViewerRequest,
  AttachViewerResponse,
  FsDeleteRequest,
  FsDeleteResponse,
  FsListBatchRequest,
  FsListBatchResponse,
  FsListRequest,
  FsListResponse,
  FsMkdirRequest,
  FsMkdirResponse,
  FsMoveRequest,
  FsMoveResponse,
  FsReadRequest,
  FsReadResponse,
  FsWriteRequest,
  FsWriteResponse,
  GetWorkspaceCaptureFileResponse,
  GetWorkspaceCaptureResponse,
  GitDiffRequest,
  GitDiffResponse,
  GitLogRequest,
  GitLogResponse,
  GitReadBatchRequest,
  GitReadBatchResponse,
  GitShowRequest,
  GitShowResponse,
  GitStatusRequest,
  GitStatusResponse,
  PtyCloseRequest,
  PtyOpenRequest,
  PtyOpenResponse,
  PtyResizeRequest,
  PtyWriteRequest,
  PublishSandboxFileArtifactRequest,
  SandboxFileArtifactReceipt,
  SandboxFileArtifactUploadProgress,
  SessionCapabilities,
  TerminalExecRequest,
  TerminalExecResponse,
  RenewViewerStreamsRequest,
  RenewViewerStreamsResponse,
  ViewerHeartbeatRequest,
  ViewerHeartbeatResponse,
} from "../types";
import type { OpenGeniRequestOptions } from "./options";
import { sessionPath } from "./requests";
import { RigsApi } from "./rigs";

/** Files, Git, captures, terminals and live views of a session's sandbox. @internal */
export class SandboxApi extends RigsApi {
  // FileSystem (Pierre tree), Git (Pierre diff), Terminal (exec + PTY). Each is a
  // synchronous API-direct point query; the fs.changed/git.changed/terminal.pty.*
  // notifications + the PTY output stream arrive on the existing event SSE.

  /** FileSystem: list a directory tree (feeds the Pierre file tree). */
  async fsList(
    workspaceId: string,
    sessionId: string,
    request: FsListRequest = {},
    options: OpenGeniRequestOptions = {},
  ): Promise<FsListResponse> {
    return await this.requestJson<FsListResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/fs/list`,
      request,
      {},
      options,
    );
  }

  /** FileSystem: hydrate several independent directories behind one sandbox lease. */
  async fsListBatch(
    workspaceId: string,
    sessionId: string,
    request: FsListBatchRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<FsListBatchResponse> {
    return await this.requestJson<FsListBatchResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/fs/list-batch`,
      request,
      {},
      options,
    );
  }

  /** FileSystem: read a file (text or base64; binary-safe, size-capped). */
  async fsRead(
    workspaceId: string,
    sessionId: string,
    request: FsReadRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<FsReadResponse> {
    return await this.requestJson<FsReadResponse>(
      "POST",
      request.workspaceOnly
        ? `${sessionPath(workspaceId, sessionId)}/fs/read-workspace`
        : `${sessionPath(workspaceId, sessionId)}/fs/read`,
      request,
      {},
      options,
    );
  }

  /** Publish one exact sandbox file into permanent workspace artifact storage.
   * A large file uploads from the sandbox itself; while it is still moving,
   * the request is repeated (following the same upload) until the receipt,
   * or until `options.signal` aborts, which stops waiting, not the upload. */
  async publishSandboxFileArtifact(
    workspaceId: string,
    sessionId: string,
    request: PublishSandboxFileArtifactRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<SandboxFileArtifactReceipt> {
    for (;;) {
      const response = await this.requestJson<
        SandboxFileArtifactReceipt | SandboxFileArtifactUploadProgress
      >(
        "POST",
        `${sessionPath(workspaceId, sessionId)}/artifacts/publish`,
        request,
        { respondAsync: "true" },
        options,
      );
      if (response.type !== "sandbox_file_upload") return response;
      await abortableReadRetryDelay(response.retryAfterMs, options.signal);
    }
  }

  /** FileSystem: write a file (last-writer-wins; emits fs.changed). */
  async fsWrite(
    workspaceId: string,
    sessionId: string,
    request: FsWriteRequest,
  ): Promise<FsWriteResponse> {
    return await this.requestJson<FsWriteResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/fs/write`,
      request,
    );
  }

  /** FileSystem: delete a path (emits fs.changed). */
  async fsDelete(
    workspaceId: string,
    sessionId: string,
    request: FsDeleteRequest,
  ): Promise<FsDeleteResponse> {
    return await this.requestJson<FsDeleteResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/fs/delete`,
      request,
    );
  }

  /** FileSystem: move/rename a path (emits fs.changed; 409 if destination exists and overwrite is false). */
  async fsMove(
    workspaceId: string,
    sessionId: string,
    request: FsMoveRequest,
  ): Promise<FsMoveResponse> {
    return await this.requestJson<FsMoveResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/fs/move`,
      request,
    );
  }

  /** FileSystem: create a directory (emits fs.changed; recursive defaults to true). */
  async fsMkdir(
    workspaceId: string,
    sessionId: string,
    request: FsMkdirRequest,
  ): Promise<FsMkdirResponse> {
    return await this.requestJson<FsMkdirResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/fs/mkdir`,
      request,
    );
  }

  /** Git: working-tree/index status (the Pierre file-status feed). */
  async gitStatus(
    workspaceId: string,
    sessionId: string,
    request: GitStatusRequest = {},
    options: OpenGeniRequestOptions = {},
  ): Promise<GitStatusResponse> {
    return await this.requestJson<GitStatusResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/git/status`,
      request,
      {},
      options,
    );
  }

  /** Git: structured diff hunks (the Pierre diff feed). */
  async gitDiff(
    workspaceId: string,
    sessionId: string,
    request: GitDiffRequest = {},
    options: OpenGeniRequestOptions = {},
  ): Promise<GitDiffResponse> {
    return await this.requestJson<GitDiffResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/git/diff`,
      request,
      {},
      options,
    );
  }

  /** Git: read status and optional diffs for several repositories behind one sandbox lease. */
  async gitReadBatch(
    workspaceId: string,
    sessionId: string,
    request: GitReadBatchRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<GitReadBatchResponse> {
    return await this.requestJson<GitReadBatchResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/git/read-batch`,
      request,
      {},
      options,
    );
  }

  /** Git: commit log. */
  async gitLog(
    workspaceId: string,
    sessionId: string,
    request: GitLogRequest = {},
  ): Promise<GitLogResponse> {
    return await this.requestJson<GitLogResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/git/log`,
      request,
    );
  }

  /** Git: show a commit (diff vs first parent) or fetch a raw blob at a ref. */
  async gitShow(
    workspaceId: string,
    sessionId: string,
    request: GitShowRequest,
  ): Promise<GitShowResponse> {
    return await this.requestJson<GitShowResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/git/show`,
      request,
    );
  }

  /** Workspace capture: the latest turn-end snapshot of the session's workspace
   *  (tree + per-repo diff + file after-image refs), served from durable storage
   *  WITHOUT warming a machine — the workbench cold-paint source. Returns
   *  `{available:false}` when no capture exists yet (fall back to the live path). */
  async getWorkspaceCapture(
    workspaceId: string,
    sessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<GetWorkspaceCaptureResponse> {
    return await this.requestJson<GetWorkspaceCaptureResponse>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/workspace/capture`,
      undefined,
      {},
      options,
    );
  }

  /** Workspace capture: a single file's after-image from the capture (revision
   *  pins a specific one; omitted → latest). Content is inline for small files,
   *  else a short-TTL signed URL; a tooLarge file returns metadata only. */
  async getWorkspaceCaptureFile(
    workspaceId: string,
    sessionId: string,
    path: string,
    revision?: number,
    options: OpenGeniRequestOptions = {},
  ): Promise<GetWorkspaceCaptureFileResponse> {
    const query: Record<string, string> = { path };
    if (revision !== undefined) query.revision = String(revision);
    return await this.requestJson<GetWorkspaceCaptureFileResponse>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/workspace/capture/file`,
      undefined,
      query,
      options,
    );
  }

  /** Terminal: run a bounded command, returning buffered stdout/stderr inline. */
  async terminalExec(
    workspaceId: string,
    sessionId: string,
    request: TerminalExecRequest,
  ): Promise<TerminalExecResponse> {
    return await this.requestJson<TerminalExecResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/terminal/exec`,
      request,
    );
  }

  /** Terminal: open an interactive PTY. Output streams on the event SSE as
   *  terminal.pty.output.delta; drive it with terminalPtyWrite. */
  async terminalPtyOpen(
    workspaceId: string,
    sessionId: string,
    request: PtyOpenRequest = {},
  ): Promise<PtyOpenResponse> {
    return await this.requestJson<PtyOpenResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/terminal/pty`,
      request,
    );
  }

  /** Terminal: send stdin to an open PTY (output rides A1). */
  async terminalPtyWrite(
    workspaceId: string,
    sessionId: string,
    request: PtyWriteRequest,
  ): Promise<void> {
    await this.requestVoid(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/terminal/pty/write`,
      request,
    );
  }

  /** Terminal: resize an open PTY. */
  async terminalPtyResize(
    workspaceId: string,
    sessionId: string,
    request: PtyResizeRequest,
  ): Promise<void> {
    await this.requestVoid(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/terminal/pty/resize`,
      request,
    );
  }

  /** Terminal: close an open PTY (idempotent). */
  async terminalPtyClose(
    workspaceId: string,
    sessionId: string,
    request: PtyCloseRequest,
  ): Promise<void> {
    await this.requestVoid(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/terminal/pty/close`,
      request,
    );
  }

  // The capability doc is the single source of UI truth (degradation is always a
  // value, never a crash). The desktop pixel plane (Channel B) is gated behind an
  // un-redacted-acknowledgment + a viewer holder; the structured terminal/files/
  // git surfaces (Channel A) ride the methods above and the event SSE.

  /** Read the negotiated capability doc for a session WITHOUT acquiring a viewer
   *  holder (no warm, no spawn). Drives capability-gated rendering: which
   *  surfaces mount, the per-surface unavailability reasons, and the lease
   *  liveness the client polls on while `cold`/`warming`. The desktop URL/token
   *  are minted in-process only when the box is warm AND the principal has
   *  acknowledged the un-redacted plane. */
  async getStreamCapabilities(
    workspaceId: string,
    sessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<SessionCapabilities> {
    return await this.requestJson<SessionCapabilities>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/stream-capabilities`,
      undefined,
      {},
      options,
    );
  }

  /** Record the calling principal's acknowledgment of the un-redacted desktop
   *  pixel plane (and, when the box is shared, the shared-exposure disclosure).
   *  The desktop viewer-attach path returns 409 until this is recorded. */
  async acknowledgeStream(
    workspaceId: string,
    sessionId: string,
    request: AcknowledgeStreamRequest = {},
  ): Promise<AcknowledgeStreamResponse> {
    return await this.requestJson<AcknowledgeStreamResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/stream-capabilities/acknowledge`,
      request,
    );
  }

  /** Attach a viewer holder (refcounted liveness — keeps the box warm while
   *  watched/used), spinning the box up in-process when cold. Exact plane flags
   *  mint only the requested short-lived credentials and enforce that plane's
   *  permission. `desktop:true` alone carries the un-redacted/shared consent
   *  gate. An entirely omitted plane set retains the legacy terminal-only
   *  meaning; current clients should send all three flags. */
  async attachViewer(
    workspaceId: string,
    sessionId: string,
    request: AttachViewerRequest = {},
    options: OpenGeniRequestOptions = {},
  ): Promise<AttachViewerResponse> {
    return await this.requestJson<AttachViewerResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/viewers`,
      request,
      {},
      options,
    );
  }

  /** New tokens for the relay streams (`relay-pty`, `relay-frames`) this viewer has
   *  open, before the held ones expire; present each on its open connection. 409 means
   *  attach again, 503 that the machine is briefly away. */
  async renewViewerStreams(
    workspaceId: string,
    sessionId: string,
    viewerId: string,
    request: RenewViewerStreamsRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<RenewViewerStreamsResponse> {
    return await this.requestJson<RenewViewerStreamsResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/viewers/${viewerId}/renew-streams`,
      request,
      {},
      options,
    );
  }

  /** Heartbeat a viewer holder (Channel-A app-level liveness). A closed laptop
   *  stops sending these → the reaper drops the holder within ~90s. Echoes
   *  `leaseEpoch` so a superseded epoch is rejected (`alive:false` → re-attach). */
  async heartbeatViewer(
    workspaceId: string,
    sessionId: string,
    viewerId: string,
    request: ViewerHeartbeatRequest,
  ): Promise<ViewerHeartbeatResponse> {
    return await this.requestJson<ViewerHeartbeatResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/viewers/${viewerId}/heartbeat`,
      request,
    );
  }

  /** Detach a viewer (delete this holder; idempotent delete-my-row). */
  async detachViewer(workspaceId: string, sessionId: string, viewerId: string): Promise<void> {
    await this.requestVoid("DELETE", `${sessionPath(workspaceId, sessionId)}/viewers/${viewerId}`);
  }
}
