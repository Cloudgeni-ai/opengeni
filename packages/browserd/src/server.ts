import {
  BROWSER_ACTION_NOTE_KIND_VERSIONS,
  BROWSER_ACTION_RECEIPT_FAILURE_REASON_PARAMETER,
  BROWSER_ACTION_RECEIPT_NOTES_PARAMETER,
  BROWSER_ACTION_RECEIPT_TARGETS_PARAMETER,
  BrowserDomReadRequest,
  BrowserDownloadExportRequest,
  BrowserDownloadListResponse,
  BrowserDownloadUploadRequest,
  BrowserDownloadUploadStatus,
  BrowserPasskeySyncRequest,
  BrowserRecordingExportReceipt,
  BrowserRecordingExportRequest,
  BrowserRecordingStartRequest,
  BrowserRecordingSummary,
  BrowserRecordingUploadRequest,
  BrowserRecordingUploadStatus,
  BrowserTargetListResponse,
  BrowserWorkspaceFileStageRequest,
  BrowserWorkspaceFileStagingRequest,
  COMPUTER_ACTION_RECEIPT_STAND_INS_PARAMETER,
  COMPUTER_ACTION_RECEIPT_UNCONFIRMED_INPUT_PARAMETER,
  COMPUTER_ACTION_RECEIPT_VALUE_COMMIT_PARAMETER,
  ComputerNativeCommand,
} from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import {
  InteractionControllerError,
  InteractionDefiniteDriverError,
  boundComputerNativeReceipt,
} from "@opengeni/interaction";
import { encodeComputerFrameMetadataHeader } from "./computer-protocol";
import { BROWSER_CONTROL_PROTOCOL_VERSION, encodeBrowserFrameMetadataHeader } from "./protocol";
import { observationNotices, safeNormalizeOrigin } from "./server/access";
import { BROWSER_CONTROL_IDLE_TIMEOUT_SECONDS } from "./server/limits";
import {
  assertOnlyKeys,
  binding,
  computerBinding,
  parseBoolean,
  parseDiagnosticKinds,
  parseImageFormat,
  parseInteger,
  pathSegments,
  requireGeneration,
  requireOpaqueId,
  requireString,
  requireUuid,
} from "./server/parameters";
import {
  parseActionCommand,
  parseComputerActionCommand,
  parseExternalAuthCommand,
  readJson,
  readJsonObject,
  routeNeedsComputerControl,
  routeNeedsControl,
} from "./server/request-parsing";
import { ProtocolError, browserReadResponse, protocolResponse, success } from "./server/responses";
import { ControlServerSessions } from "./server/sessions";
import type { BrowserControlServerOptions, BrowserServer } from "./server/types";
import { summarizeUpdateBlockers } from "./update-admission";

/**
 * An action request answers only once its action or batch finished, which
 * its declared waits may let run past the server's idle timeout; the server
 * may then reset the connection while the batch keeps running. Bun clamps a
 * per-request idle timeout to 255 seconds, so turn it off for this request:
 * the caller's deadline, derived from the same declared waits, bounds it, and
 * a caller that gives up closes the connection. The timer belongs to the
 * connection, so it is restored once the action settles: later requests on a
 * kept-alive connection, and the idle connection itself, keep the timeout.
 */
async function withoutActionIdleTimeout<T>(
  server: BrowserServer,
  request: Request,
  action: () => Promise<T>,
): Promise<T> {
  server.timeout(request, 0);
  try {
    return await action();
  } finally {
    try {
      server.timeout(request, BROWSER_CONTROL_IDLE_TIMEOUT_SECONDS);
    } catch {
      // The connection already closed; there is no timer left to restore.
    }
  }
}

export class BrowserControlServer extends ControlServerSessions {
  static start(options: BrowserControlServerOptions): BrowserControlServer {
    return new BrowserControlServer(options);
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return await this.stopPromise;
    this.stopping = true;
    this.stopPromise = this.performStop();
    return await this.stopPromise;
  }

  private async performStop(): Promise<void> {
    const failures: unknown[] = [];
    const sockets = [...this.sockets];
    for (const socket of sockets) {
      if (socket.data.expiryTimer) clearTimeout(socket.data.expiryTimer);
      socket.data.expiryTimer = null;
      this.onSocketClose(socket);
      socket.terminate();
    }
    const subscriptionResults = await Promise.allSettled(
      sockets.map(async (socket) => {
        if (socket.data.kind !== "computer_rfb") await socket.data.subscription?.close();
      }),
    );
    for (const result of subscriptionResults) {
      if (result.status === "rejected") failures.push(result.reason);
    }
    // Bun's stop promise does not settle after a server has upgraded a websocket,
    // even after that socket is terminated. The synchronous call still closes the
    // listener; unref guarantees a stale internal handle cannot retain the daemon.
    const serverStop = this.server.stop(true);
    this.server.unref();
    void serverStop.catch(() => undefined);
    await Promise.allSettled(this.lifecycleTails.values());
    if (this.closeSupervisorOnStop) {
      const supervisorResults = await Promise.allSettled([
        this.supervisor.close(),
        ...(this.computerSupervisor ? [this.computerSupervisor.close()] : []),
      ]);
      for (const result of supervisorResults) {
        if (result.status === "rejected") failures.push(result.reason);
      }
    }
    // Closing the listener or a viewer is not the lifetime of work it already
    // accepted. Join real HTTP/native work and queued socket validation too.
    if (this.activeRequests > 0) {
      await new Promise<void>((resolve) => {
        this.settleRequests = resolve;
      });
    }
    while (this.producers.size > 0) {
      await Promise.allSettled([...this.producers]);
    }
    if (this.unsettledProducer) failures.push(new Error("controller producer cleanup is unproved"));
    this.authorities.clear();
    this.computerAuthorities.clear();
    if (failures.length > 0) {
      throw new AggregateError(failures, "interaction controller shutdown failed");
    }
  }

  protected async handleFetch(
    request: Request,
    server: BrowserServer,
  ): Promise<Response | undefined> {
    const origin = request.headers.get("origin");
    const normalizedOrigin = origin ? safeNormalizeOrigin(origin) : null;
    if (origin && (!normalizedOrigin || !this.allowedOrigins.has(normalizedOrigin))) {
      return protocolResponse(new ProtocolError("permission_denied", "origin is not allowed", 403));
    }
    // Count queued JSON and route work before the first await. Supervisor idle
    // alone does not include an HTTP request still parsing its create payload.
    this.activeRequests += 1;
    try {
      if (request.method === "OPTIONS") {
        return this.withCors(this.preflight(request), normalizedOrigin);
      }
      if (this.stopping) {
        return this.withCors(
          protocolResponse(
            new ProtocolError("resource_unavailable", "browser controller is stopping", 503, true),
          ),
          normalizedOrigin,
        );
      }
      const pathname = new URL(request.url).pathname;
      if (
        this.updateOperation !== null &&
        pathname !== "/healthz" &&
        pathname !== "/v1/runtime" &&
        pathname !== "/v1/runtime/update"
      ) {
        throw new ProtocolError(
          "resource_unavailable",
          "browser controller is draining for update",
          503,
          true,
        );
      }
      const response = await this.route(request, server);
      return response ? this.withCors(response, normalizedOrigin) : undefined;
    } catch (error) {
      // Unexpected errors and every driver failure are reported for local
      // diagnosis; the reporter redacts them like the response's diagnostic.
      let driverFailed = false;
      const response = protocolResponse(error, () => {
        driverFailed = true;
      });
      const unexpected =
        !(error instanceof ProtocolError) && !(error instanceof InteractionControllerError);
      if (unexpected || driverFailed) {
        const known =
          error instanceof ProtocolError ||
          error instanceof InteractionControllerError ||
          error instanceof InteractionDefiniteDriverError;
        try {
          this.onUnexpectedError?.(error, {
            method: request.method,
            pathname: new URL(request.url).pathname,
            kind: driverFailed && known ? "driver_failed" : "unexpected",
          });
        } catch {
          // Diagnostics must never alter the controller response contract.
        }
      }
      return this.withCors(response, normalizedOrigin);
    } finally {
      this.activeRequests -= 1;
      if (this.activeRequests === 0) {
        this.settleRequests?.();
        this.settleRequests = null;
      }
    }
  }

  private async route(request: Request, server: BrowserServer): Promise<Response | undefined> {
    const url = new URL(request.url);
    const segments = pathSegments(url.pathname);
    if (segments.length === 1 && segments[0] === "healthz" && request.method === "GET") {
      return success({
        ok: true,
        protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
      });
    }
    if (segments.length === 2 && segments[0] === "v1" && segments[1] === "origins") {
      this.requireAdmin(request);
      if (request.method === "GET") return success({ origins: [...this.allowedOrigins].sort() });
      if (request.method === "PUT") return await this.addAllowedOrigins(request);
      throw new ProtocolError("invalid_action", "method not allowed", 405);
    }
    if (segments.length === 2 && segments[0] === "v1" && segments[1] === "runtime") {
      this.requireAdmin(request);
      if (request.method !== "GET") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      return success({
        idle: this.runtimeIdle(),
        empty: this.runtimeEmpty(),
      });
    }
    if (
      segments.length === 3 &&
      segments[0] === "v1" &&
      segments[1] === "runtime" &&
      segments[2] === "update"
    ) {
      this.requireAdmin(request);
      if (request.method !== "POST" && request.method !== "DELETE")
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      const body = await readJsonObject(request);
      assertOnlyKeys(body, ["operationId"]);
      const operationId = requireUuid(body.operationId, "update operation id");
      if (request.method === "DELETE") {
        if (this.updateOperation !== null && this.updateOperation !== operationId)
          throw new ProtocolError("resource_unavailable", "update operation owner differs", 409);
        if (this.updateOperation === operationId) this.updateOperation = null;
        return success({ idle: this.runtimeIdle(), operationId, released: true });
      }
      if (this.updateOperation !== null && this.updateOperation !== operationId)
        return success({
          idle: false,
          operationId,
          blockers: [{ kind: "controller_previous_update", count: 1 }],
        });
      const blockers = this.updateBlockers();
      const idle = blockers.length === 0;
      if (idle) this.updateOperation = operationId;
      return success({
        idle,
        operationId,
        ...(blockers.length ? { blockers: summarizeUpdateBlockers(blockers) } : {}),
      });
    }
    if (
      segments[0] === "v1" &&
      segments[1] === "stored-browser-sessions" &&
      (segments.length === 2 || (segments.length === 3 && segments[2] === "remove"))
    ) {
      this.requireAdmin(request);
      if (request.method !== (segments.length === 2 ? "GET" : "POST"))
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      return segments.length === 2
        ? success({ browserSessionIds: await this.supervisor.storedSessions() })
        : await this.removeStoredSessions(request);
    }
    if (segments[0] === "v1" && segments[1] === "computer-sessions") {
      if (!this.computerSupervisor) {
        throw new ProtocolError("unsupported", "computer controller is unavailable", 422);
      }
      return await this.routeComputer(request, server, segments, url);
    }
    if (segments[0] !== "v1" || segments[1] !== "browser-sessions") {
      throw new ProtocolError("resource_not_found", "route not found", 404);
    }
    if (segments.length === 2) {
      this.requireAdmin(request);
      if (request.method === "GET") return success(this.supervisor.listSessions());
      if (request.method === "POST") return await this.createSession(request);
      throw new ProtocolError("invalid_action", "method not allowed", 405);
    }

    const browserSessionId = requireUuid(segments[2], "browser session id");
    if (segments.length === 4 && segments[3] === "end") {
      this.requireAdmin(request);
      if (request.method !== "POST") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      return await this.endSession(browserSessionId, request);
    }
    if (segments.length === 4 && segments[3] === "wait-hold") {
      this.requireAdmin(request);
      if (request.method !== "POST") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      const body = await readJsonObject(request);
      assertOnlyKeys(body, ["controllerGeneration", "until"]);
      const controllerGeneration = requireGeneration(body.controllerGeneration);
      const until = Date.parse(requireString(body.until, "until", 64));
      if (!Number.isFinite(until)) {
        throw new ProtocolError("invalid_action", "until must be an ISO timestamp", 400);
      }
      // Advisory and idempotent: it never launches, recovers or uses the
      // browser, so no lifecycle lock is needed.
      return success({
        held: await this.supervisor.holdForWait(
          { browserSessionId, controllerGeneration },
          { until },
        ),
      });
    }
    if (segments.length === 4 && segments[3] === "view-grants") {
      this.requireAdmin(request);
      if (request.method !== "POST") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      return await this.createViewGrant(browserSessionId, request);
    }
    if (segments.length === 4 && segments[3] === "state-captures") {
      this.requireAdmin(request);
      if (request.method !== "POST") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      return await this.captureState(browserSessionId, request);
    }
    if (segments.length >= 5 && segments[3] === "working-copy") {
      this.requireAdmin(request);
      if (segments.length === 5 && segments[4] === "inspection" && request.method === "POST") {
        return await this.inspectWorkingCopy(browserSessionId, request);
      }
      if (segments.length === 5 && segments[4] === "adoptions" && request.method === "POST") {
        return await this.adoptWorkingCopy(browserSessionId, request);
      }
      if (
        segments.length === 7 &&
        segments[4] === "adoptions" &&
        segments[6] === "revert" &&
        request.method === "POST"
      ) {
        return await this.revertWorkingCopyAdoption(
          browserSessionId,
          requireUuid(segments[5], "adoption operation id"),
          request,
        );
      }
      if (segments.length === 6 && segments[4] === "adoptions" && request.method === "GET") {
        return success(
          await this.supervisor.workingCopyAdoptionStatus({
            browserSessionId,
            operationId: requireUuid(segments[5], "adoption operation id"),
          }),
        );
      }
      throw new ProtocolError("invalid_action", "method not allowed", 405);
    }
    if (segments.length === 6 && segments[3] === "targets" && segments[5] === "frames") {
      if (request.method !== "GET") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      return this.upgradeFrames(request, server, browserSessionId, segments[4]!, url);
    }

    const authority = this.requireSession(
      request,
      browserSessionId,
      routeNeedsControl(segments, request),
    );
    const reference = binding(authority);
    if (segments.length === 4 && segments[3] === "frame-health") {
      if (request.method !== "GET") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      return success(this.frameHealth(reference));
    }
    if (segments.length === 4 && segments[3] === "targets") {
      if (request.method === "GET") {
        return await browserReadResponse(
          "target inventory",
          () => this.supervisor.listTargets(reference),
          this.readFailureReporter(request),
        );
      }
      if (request.method === "POST") {
        const body = await readJsonObject(request);
        assertOnlyKeys(body, ["url"]);
        const target = await this.supervisor.openTarget(
          reference,
          body.url === undefined ? undefined : requireString(body.url, "url", 16_384),
        );
        return success(target, 201);
      }
      throw new ProtocolError("invalid_action", "method not allowed", 405);
    }
    if (
      segments.length === 5 &&
      segments[3] === "targets" &&
      segments[4] === "open-with-inventory"
    ) {
      if (request.method !== "POST") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      const body = await readJsonObject(request);
      assertOnlyKeys(body, ["url"]);
      const targets = await this.supervisor.openTargetWithInventory(
        reference,
        body.url === undefined ? undefined : requireString(body.url, "url", 16_384),
      );
      return success(BrowserTargetListResponse.parse({ ...reference, targets }), 201);
    }
    if (segments.length === 4 && segments[3] === "actions") {
      if (request.method !== "POST") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      const command = parseActionCommand(await readJson(request));
      if (command.browserSessionId !== browserSessionId) {
        throw new ProtocolError(
          "operation_conflict",
          "action targets another browser session",
          409,
        );
      }
      const receipt = await withoutActionIdleTimeout(
        server,
        request,
        async () => await this.supervisor.action(command, observationNotices(url)),
      );
      // Older clients parse receipts strictly. Return resolved targets,
      // per-action notes and the operator-only failure reason only to a
      // caller that asked for them, and only the note kinds its version of
      // the receipt knows.
      const { targets, notes, failureReason, ...base } = receipt;
      const notesVersion = Number(url.searchParams.get(BROWSER_ACTION_RECEIPT_NOTES_PARAMETER));
      const knownNotes = notes?.filter(
        (note) => BROWSER_ACTION_NOTE_KIND_VERSIONS[note.kind] <= notesVersion,
      );
      return success({
        ...base,
        ...(targets !== undefined &&
        url.searchParams.get(BROWSER_ACTION_RECEIPT_TARGETS_PARAMETER) === "1"
          ? { targets }
          : {}),
        ...(knownNotes !== undefined && knownNotes.length > 0 ? { notes: knownNotes } : {}),
        ...(failureReason !== undefined &&
        url.searchParams.get(BROWSER_ACTION_RECEIPT_FAILURE_REASON_PARAMETER) === "1"
          ? { failureReason }
          : {}),
      });
    }
    if (
      segments.length === 7 &&
      segments[3] === "operations" &&
      segments[5] === "workspace-files" &&
      segments[6] === "stagings"
    ) {
      if (request.method !== "POST") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      const operationId = requireUuid(segments[4], "operation id");
      const staging = BrowserWorkspaceFileStagingRequest.safeParse(await readJson(request));
      if (!staging.success) {
        throw new ProtocolError(
          "invalid_action",
          "workspace-file staging authority is invalid",
          400,
        );
      }
      if (staging.data.stage.operationId !== operationId) {
        throw new ProtocolError(
          "operation_conflict",
          "workspace-file staging authority targets another operation",
          409,
        );
      }
      return success(
        await this.supervisor.stagingWorkspaceFiles(
          reference,
          staging.data.stage,
          staging.data.waitMs,
        ),
      );
    }
    if (
      segments.length === 6 &&
      segments[3] === "operations" &&
      segments[5] === "workspace-files"
    ) {
      if (request.method !== "POST") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      const operationId = requireUuid(segments[4], "operation id");
      const staged = BrowserWorkspaceFileStageRequest.safeParse(await readJson(request));
      if (!staged.success) {
        throw new ProtocolError(
          "invalid_action",
          "workspace-file staging authority is invalid",
          400,
        );
      }
      if (staged.data.operationId !== operationId) {
        throw new ProtocolError(
          "operation_conflict",
          "workspace-file staging authority targets another operation",
          409,
        );
      }
      return success(await this.supervisor.stageWorkspaceFiles(reference, staged.data));
    }
    if (segments.length === 4 && segments[3] === "external-auth") {
      if (request.method !== "POST") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      const command = parseExternalAuthCommand(await readJson(request));
      if (command.browserSessionId !== browserSessionId) {
        throw new ProtocolError(
          "operation_conflict",
          "external authentication targets another browser session",
          409,
        );
      }
      return success(await this.supervisor.externalAuth(command));
    }
    if (segments.length === 4 && segments[3] === "downloads") {
      if (request.method !== "GET") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      return success(
        BrowserDownloadListResponse.parse({
          ...reference,
          downloads: await this.supervisor.listDownloads(reference),
        }),
      );
    }
    if (segments.length === 4 && segments[3] === "clipboard") {
      if (request.method !== "GET") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      return success(this.supervisor.readClipboard(reference));
    }
    if (segments.length === 5 && segments[3] === "passkeys" && segments[4] === "sync") {
      if (request.method !== "POST") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      // The owner rides in the query, which controllers that predate it ignore.
      const owner = url.searchParams.get("owner");
      const body = await readJson(request);
      const sync = BrowserPasskeySyncRequest.safeParse(
        owner !== null && isRecord(body) ? { ...body, owner } : body,
      );
      if (!sync.success) {
        throw new ProtocolError("invalid_action", "passkey sync request is invalid", 400);
      }
      if (sync.data.browserSessionId !== browserSessionId) {
        throw new ProtocolError(
          "operation_conflict",
          "passkey sync targets another browser session",
          409,
        );
      }
      const { credentialsTag, ...answer } = await this.supervisor.passkeySync(sync.data);
      // Older APIs parse the response strictly, so the tag goes to those that ask.
      const response =
        url.searchParams.get("credentialsTag") === "1"
          ? { ...answer, credentialsTag: credentialsTag ?? null }
          : answer;
      if (url.searchParams.get("backupFlags") === "1") {
        return success({ ...response, supportsBackupFlags: true });
      }
      // Older APIs strictly parse registration material too. Keep their wire
      // shape unchanged; the pending event retains its original flags until
      // acknowledged, so an upgraded caller can still retrieve them.
      return success({
        ...response,
        events: response.events.map((event) => {
          if (event.type !== "registered") return event;
          const {
            backupEligibility: _eligibility,
            backupState: _state,
            ...credential
          } = event.credential;
          return { ...event, credential };
        }),
      });
    }
    if (segments.length === 4 && segments[3] === "recordings") {
      if (request.method !== "POST") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      const start = BrowserRecordingStartRequest.safeParse(await readJson(request));
      if (!start.success) {
        throw new ProtocolError("invalid_action", "recording start request is invalid", 400);
      }
      return success(
        BrowserRecordingSummary.parse(
          await this.supervisor.startRecording(reference, start.data.targetId),
        ),
      );
    }
    if (segments.length === 5 && segments[3] === "recordings") {
      if (request.method !== "GET") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      const recordingId = requireUuid(segments[4], "recording id");
      return success(
        BrowserRecordingSummary.parse(this.supervisor.recordingStatus(reference, recordingId)),
      );
    }
    if (segments.length === 6 && segments[3] === "recordings" && segments[5] === "stop") {
      if (request.method !== "POST") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      const recordingId = requireUuid(segments[4], "recording id");
      return success(
        BrowserRecordingSummary.parse(await this.supervisor.stopRecording(reference, recordingId)),
      );
    }
    if (segments.length === 6 && segments[3] === "recordings" && segments[5] === "exports") {
      if (request.method !== "POST") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      const recordingId = requireUuid(segments[4], "recording id");
      const exported = BrowserRecordingExportRequest.safeParse(await readJson(request));
      if (!exported.success || exported.data.recordingId !== recordingId) {
        throw new ProtocolError("invalid_action", "recording export authority is invalid", 400);
      }
      const receipt = await this.supervisor.exportRecording(
        reference,
        recordingId,
        exported.data.upload,
      );
      return success(BrowserRecordingExportReceipt.parse({ recordingId, ...receipt }));
    }
    if (segments.length === 6 && segments[3] === "recordings" && segments[5] === "uploads") {
      if (request.method !== "POST") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      const recordingId = requireUuid(segments[4], "recording id");
      const uploading = BrowserRecordingUploadRequest.safeParse(await readJson(request));
      if (!uploading.success || uploading.data.recordingId !== recordingId) {
        throw new ProtocolError("invalid_action", "recording upload authority is invalid", 400);
      }
      const status = await this.supervisor.uploadRecording(
        reference,
        recordingId,
        uploading.data.upload,
        uploading.data.waitMs,
        uploading.data.replace ?? false,
      );
      return success(BrowserRecordingUploadStatus.parse({ recordingId, ...status }));
    }
    if (segments.length === 5 && segments[3] === "downloads") {
      if (request.method !== "GET") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      const download = await this.supervisor.getDownload(
        reference,
        requireUuid(segments[4], "download id"),
      );
      if (!download) throw new ProtocolError("resource_not_found", "download not found", 404);
      // An API that can plan signed part uploads asks; older APIs strictly
      // parse the download, so their wire shape stays unchanged.
      if (url.searchParams.get("uploadParts") === "1") {
        return success({ ...download, uploadParts: true });
      }
      return success(download);
    }
    if (segments.length === 6 && segments[3] === "downloads" && segments[5] === "exports") {
      if (request.method !== "POST") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      const downloadId = requireUuid(segments[4], "download id");
      const exported = BrowserDownloadExportRequest.safeParse(await readJson(request));
      if (!exported.success) {
        throw new ProtocolError("invalid_action", "download export authority is invalid", 400);
      }
      if (exported.data.downloadId !== downloadId) {
        throw new ProtocolError(
          "operation_conflict",
          "download export targets another resource",
          409,
        );
      }
      return success(await this.supervisor.exportDownload(reference, exported.data));
    }
    if (segments.length === 6 && segments[3] === "downloads" && segments[5] === "uploads") {
      if (request.method !== "POST") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      const downloadId = requireUuid(segments[4], "download id");
      const uploading = BrowserDownloadUploadRequest.safeParse(await readJson(request));
      if (!uploading.success) {
        throw new ProtocolError("invalid_action", "download export authority is invalid", 400);
      }
      if (uploading.data.downloadId !== downloadId) {
        throw new ProtocolError(
          "operation_conflict",
          "download export targets another resource",
          409,
        );
      }
      const status = await this.supervisor.uploadDownload(reference, uploading.data);
      // An API that follows progress asks for it; older APIs strictly parse
      // the status, so their wire shape stays unchanged.
      const { uploadedBytes, ...rest } = status;
      return success(
        BrowserDownloadUploadStatus.parse(
          url.searchParams.get("progress") === "1" && uploadedBytes !== undefined ? status : rest,
        ),
      );
    }
    if (segments.length === 5 && segments[3] === "operations") {
      if (request.method !== "GET") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      const operationId = requireUuid(segments[4], "operation id");
      const receipt = this.supervisor.receipt(reference, operationId);
      if (!receipt) throw new ProtocolError("resource_not_found", "operation not found", 404);
      return success(receipt);
    }
    if (segments.length < 5 || segments[3] !== "targets") {
      throw new ProtocolError("resource_not_found", "route not found", 404);
    }
    const targetId = requireOpaqueId(segments[4], "target id");
    if (segments.length === 5 && request.method === "DELETE") {
      return success(await this.supervisor.closeTarget(reference, targetId));
    }
    if (segments.length !== 6) {
      throw new ProtocolError("resource_not_found", "route not found", 404);
    }
    const operation = segments[5];
    if (operation === "select" && request.method === "POST") {
      return success(
        await this.supervisor.selectTarget(reference, targetId, observationNotices(url)),
      );
    }
    if (operation === "observation" && request.method === "GET") {
      return await browserReadResponse(
        "observation",
        () => this.supervisor.observe(reference, targetId, observationNotices(url)),
        this.readFailureReporter(request),
      );
    }
    if (operation === "state" && request.method === "GET") {
      return await browserReadResponse(
        "observation",
        () => this.supervisor.targetState(reference, targetId),
        this.readFailureReporter(request),
      );
    }
    if (operation === "dom-read" && request.method === "POST") {
      const parsed = BrowserDomReadRequest.safeParse(await readJson(request));
      if (!parsed.success) {
        throw new ProtocolError("invalid_action", "browser DOM read request is invalid", 400);
      }
      return await browserReadResponse(
        "observation",
        () => this.supervisor.readDom(reference, targetId, parsed.data),
        this.readFailureReporter(request),
      );
    }
    if (operation === "diagnostics" && request.method === "GET") {
      return success(
        await this.supervisor.debug(reference, targetId, {
          ...(url.searchParams.has("kinds")
            ? { kinds: parseDiagnosticKinds(url.searchParams.get("kinds")!) }
            : {}),
          ...(url.searchParams.has("after")
            ? {
                afterSequence: parseInteger(
                  url.searchParams.get("after"),
                  "after",
                  0,
                  Number.MAX_SAFE_INTEGER,
                ),
              }
            : {}),
          ...(url.searchParams.has("limit")
            ? {
                limit: parseInteger(url.searchParams.get("limit"), "limit", 1, 1_000),
              }
            : {}),
        }),
      );
    }
    if (operation === "screenshot" && request.method === "GET") {
      const options = {
        ...(url.searchParams.has("format")
          ? { format: parseImageFormat(url.searchParams.get("format")) }
          : {}),
        ...(url.searchParams.has("quality")
          ? {
              quality: parseInteger(url.searchParams.get("quality"), "quality", 1, 100),
            }
          : {}),
        ...(url.searchParams.has("fullPage")
          ? {
              fullPage: parseBoolean(url.searchParams.get("fullPage"), "fullPage"),
            }
          : {}),
      };
      return await browserReadResponse(
        "screenshot",
        () => this.supervisor.screenshot(reference, targetId, options),
        this.readFailureReporter(request),
        (frame) =>
          new Response(new Uint8Array(frame.data), {
            status: 200,
            headers: {
              "cache-control": "no-store",
              "content-type": frame.mediaType,
              "x-opengeni-browser-frame": encodeBrowserFrameMetadataHeader(frame),
              ...(frame.inexactScrollbars
                ? // A separate header: older readers reject unknown metadata fields
                  // but ignore unknown headers.
                  { "x-opengeni-browser-frame-note": "inexact-scrollbars" }
                : {}),
              ...(frame.hiddenScrolledHeight
                ? {
                    "x-opengeni-browser-frame-hidden-scrolled-height": String(
                      frame.hiddenScrolledHeight,
                    ),
                  }
                : {}),
            },
          }),
      );
    }
    throw new ProtocolError("resource_not_found", "route not found", 404);
  }

  private async routeComputer(
    request: Request,
    server: BrowserServer,
    segments: readonly string[],
    url: URL,
  ): Promise<Response | undefined> {
    const supervisor = this.computerSupervisor;
    if (!supervisor)
      throw new ProtocolError("unsupported", "computer controller is unavailable", 422);
    if (segments.length === 2) {
      this.requireAdmin(request);
      if (request.method === "GET") return success(supervisor.listSessions());
      if (request.method === "POST") return await this.createComputerSession(request);
      throw new ProtocolError("invalid_action", "method not allowed", 405);
    }
    const computerSessionId = requireUuid(segments[2], "computer session id");
    if (segments.length === 4 && segments[3] === "end") {
      this.requireAdmin(request);
      if (request.method !== "POST") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      return await this.endComputerSession(computerSessionId, request);
    }
    if (segments.length === 4 && segments[3] === "view-grants") {
      this.requireAdmin(request);
      if (request.method !== "POST") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      return await this.createComputerViewGrant(computerSessionId, request);
    }
    if (segments.length === 6 && segments[3] === "targets" && segments[5] === "frames") {
      if (request.method !== "GET") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      return this.upgradeComputerFrames(request, server, computerSessionId, segments[4]!, url);
    }
    if (segments.length === 6 && segments[3] === "targets" && segments[5] === "rfb") {
      if (request.method !== "GET") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      return await this.upgradeComputerRfb(request, server, computerSessionId, segments[4]!);
    }

    const authority = this.requireComputerSession(
      request,
      computerSessionId,
      routeNeedsComputerControl(segments),
    );
    const reference = computerBinding(authority);
    if (segments.length === 4 && segments[3] === "targets") {
      if (request.method === "GET") return success(await supervisor.listTargets(reference));
      throw new ProtocolError("invalid_action", "method not allowed", 405);
    }
    if (segments.length === 4 && segments[3] === "clipboard") {
      if (request.method === "GET") return success(await supervisor.clipboard(reference));
      throw new ProtocolError("invalid_action", "method not allowed", 405);
    }
    if (segments.length === 4 && segments[3] === "native-calls") {
      if (request.method !== "POST")
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      const command = ComputerNativeCommand.parse(await readJson(request));
      if (command.computerSessionId !== computerSessionId)
        throw new ProtocolError(
          "operation_conflict",
          "native call targets another computer session",
          409,
        );
      return success(boundComputerNativeReceipt(await supervisor.nativeCall(command)));
    }
    if (segments.length === 4 && segments[3] === "actions") {
      if (request.method !== "POST") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      const command = parseComputerActionCommand(await readJson(request));
      if (command.computerSessionId !== computerSessionId) {
        throw new ProtocolError(
          "operation_conflict",
          "action targets another computer session",
          409,
        );
      }
      const receipt = await withoutActionIdleTimeout(
        server,
        request,
        async () => await supervisor.action(command),
      );
      // Older clients parse receipts strictly. Return role stand-ins and
      // unconfirmed input and value commits only to a caller that asked for each.
      const { roleStandIns, unconfirmedInput, valueCommit, ...plain } = receipt;
      return success({
        ...plain,
        ...(roleStandIns &&
        url.searchParams.get(COMPUTER_ACTION_RECEIPT_STAND_INS_PARAMETER) === "1"
          ? { roleStandIns }
          : {}),
        ...(unconfirmedInput &&
        url.searchParams.get(COMPUTER_ACTION_RECEIPT_UNCONFIRMED_INPUT_PARAMETER) === "1"
          ? { unconfirmedInput }
          : {}),
        ...(valueCommit &&
        url.searchParams.get(COMPUTER_ACTION_RECEIPT_VALUE_COMMIT_PARAMETER) === "1"
          ? { valueCommit }
          : {}),
      });
    }
    if (segments.length === 4 && segments[3] === "heartbeat") {
      if (request.method !== "POST") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      await supervisor.heartbeat(reference);
      return success({ alive: true });
    }
    if (segments.length === 5 && segments[3] === "operations") {
      if (request.method !== "GET") {
        throw new ProtocolError("invalid_action", "method not allowed", 405);
      }
      const operationId = requireUuid(segments[4], "operation id");
      const receipt = supervisor.receipt(reference, operationId);
      if (!receipt) throw new ProtocolError("resource_not_found", "operation not found", 404);
      return success(boundComputerNativeReceipt(receipt));
    }
    if (segments.length !== 6 || segments[3] !== "targets") {
      throw new ProtocolError("resource_not_found", "route not found", 404);
    }
    const targetId = requireOpaqueId(segments[4], "target id");
    if (segments[5] === "observation" && request.method === "GET") {
      return success(await supervisor.observe(reference, targetId));
    }
    if (segments[5] === "screenshot" && request.method === "GET") {
      const frame = await supervisor.capture(reference, targetId, {
        ...(url.searchParams.has("format")
          ? { format: parseImageFormat(url.searchParams.get("format")) }
          : {}),
        ...(url.searchParams.has("quality")
          ? {
              quality: parseInteger(url.searchParams.get("quality"), "quality", 1, 100),
            }
          : {}),
        ...(url.searchParams.has("maxWidth")
          ? {
              maxWidth: parseInteger(url.searchParams.get("maxWidth"), "maxWidth", 1, 4_096),
            }
          : {}),
        ...(url.searchParams.has("maxHeight")
          ? {
              maxHeight: parseInteger(url.searchParams.get("maxHeight"), "maxHeight", 1, 4_096),
            }
          : {}),
      });
      return new Response(new Uint8Array(frame.data), {
        status: 200,
        headers: {
          "cache-control": "no-store",
          "content-type": frame.mediaType,
          "x-opengeni-computer-frame": encodeComputerFrameMetadataHeader(frame),
        },
      });
    }
    throw new ProtocolError("resource_not_found", "route not found", 404);
  }
}
