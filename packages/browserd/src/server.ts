import {
  ComputerCursorIdentity,
  ComputerNativeCommand,
  interactionDriverDiagnostic,
  type InteractionDriverDiagnostic,
  type InteractionFailureReason,
} from "@opengeni/contracts";
import { boundComputerNativeReceipt } from "@opengeni/interaction";
import { createHash, timingSafeEqual } from "node:crypto";
import { connect, type Socket } from "node:net";
import { summarizeUpdateBlockers, type UpdateBlocker } from "./update-admission";
import {
  BROWSER_ACTION_NOTE_KIND_VERSIONS,
  BROWSER_ACTION_RECEIPT_FAILURE_REASON_PARAMETER,
  BROWSER_ACTION_RECEIPT_NOTES_PARAMETER,
  BROWSER_ACTION_RECEIPT_TARGETS_PARAMETER,
  BROWSER_OBSERVATION_NOTICES_PARAMETER,
  BROWSER_SESSION_NO_OBSERVATION_PARAMETER,
  BROWSER_CONTROL_PORT,
  COMPUTER_ACTION_RECEIPT_STAND_INS_PARAMETER,
  COMPUTER_ACTION_RECEIPT_UNCONFIRMED_INPUT_PARAMETER,
  COMPUTER_ACTION_RECEIPT_VALUE_COMMIT_PARAMETER,
  BROWSER_PROFILE_ARTIFACT_FORMAT,
  BrowserActionCommand,
  BrowserDownloadExportRequest,
  BrowserDownloadUploadRequest,
  BrowserDownloadUploadStatus,
  BrowserRecordingExportReceipt,
  BrowserRecordingExportRequest,
  BrowserRecordingStartRequest,
  BrowserRecordingSummary,
  BrowserRecordingUploadRequest,
  BrowserRecordingUploadStatus,
  BrowserDiagnosticKind,
  BrowserDownloadListResponse,
  BrowserDomReadRequest,
  BrowserExternalAuthCommand,
  BrowserPasskeySyncRequest,
  BrowserRevisionMaterialization,
  type BrowserActionCommand as BrowserActionCommandValue,
  type BrowserExternalAuthCommand as BrowserExternalAuthCommandValue,
  BrowserTargetListResponse,
  BrowserWorkspaceFileStageRequest,
  BrowserWorkspaceFileStagingRequest,
  ComputerActionCommand,
  COMPUTER_RFB_WEBSOCKET_PROTOCOL,
  type ComputerActionCommand as ComputerActionCommandValue,
  NetworkRouteConsistency,
  type InteractionError,
} from "@opengeni/contracts";
import {
  InteractionControllerError,
  InteractionDefiniteDriverError,
  InteractionOutcomeUnknownDriverError,
} from "@opengeni/interaction";
import {
  CdpCommandTimeoutError,
  CdpProtocolError,
  CdpResponseRefusedError,
  CdpSessionDetachedError,
  CdpTransportError,
} from "./cdp";
import { BrowserWorkingRuntimeUnavailableError } from "./working-runtime-journal";
import {
  WorkingCopyAdoptionError,
  type BrowserWorkingCopyAuthorityInput,
} from "./working-copy-adoption";
import type { ComputerFrameSubscription, ComputerFrameStreamOptions } from "./computer-media";
import {
  COMPUTER_CONTROL_WEBSOCKET_PROTOCOL,
  encodeComputerFrameMetadataHeader,
  encodeComputerFrameMessage,
} from "./computer-protocol";
import {
  ComputerSupervisor,
  type ComputerSessionReference,
  type ComputerSupervisorSessionOptions,
} from "./computer-supervisor";
import type { BrowserFrameSubscription, BrowserFrameStreamOptions } from "./media";
import {
  BROWSER_CONTROL_MAX_JSON_BYTES,
  BROWSER_CONTROL_PROTOCOL_VERSION,
  BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX,
  BROWSER_CONTROL_WEBSOCKET_PROTOCOL,
  encodeBrowserFrameMetadataHeader,
  encodeBrowserFrameMessage,
} from "./protocol";
import {
  BrowserSupervisor,
  type BrowserSessionReference,
  type BrowserStateCaptureInput,
  type BrowserStateRestoreInput,
  type BrowserSupervisorSessionOptions,
} from "./supervisor";
import { RfbClientFilter } from "./rfb-client-filter";
import { errorMessage, isRecord } from "@opengeni/contracts/values";

const TOKEN_PATTERN = /^[A-Za-z0-9._~-]{32,2048}$/u;
const MAX_TOKEN_GENERATION = Number.MAX_SAFE_INTEGER;
const MAX_ALLOWED_ORIGINS = 64;
const MAX_VIEW_GRANTS_PER_SESSION = 64;
const MAX_VIEW_GRANT_TTL_MS = 10 * 60_000;
const MAX_RFB_INPUT_BUFFER_BYTES = 1024 * 1024;

type ViewGrant = {
  id: string;
  digest: Buffer;
  expiresAt: string;
  expiresAtMs: number;
};

type ComputerRfbScope = {
  targetId: string;
  targetGeneration: string;
  inputAllowed: boolean;
};
type ComputerViewGrant = ViewGrant & { rfbScope: ComputerRfbScope | null };

type SessionAuthority = BrowserSessionReference & {
  tokenGeneration: number;
  controlDigest: Buffer;
  viewDigest: Buffer;
  viewGrants: Map<string, ViewGrant>;
};

type SessionAuthorization =
  | { authority: SessionAuthority; kind: "session" }
  | { authority: SessionAuthority; kind: "grant"; grant: ViewGrant };

type BrowserSocketData = {
  kind: "browser";
  reference: BrowserSessionReference;
  authorization:
    | { kind: "session"; tokenGeneration: number }
    | { kind: "grant"; grantId: string; expiresAtMs: number };
  targetId: string;
  options: BrowserFrameStreamOptions;
  subscription: BrowserFrameSubscription | null;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  openedAt: number;
  framesSent: number;
  lastSentAt: number | null;
};

type ComputerSessionAuthority = ComputerSessionReference & {
  tokenGeneration: number;
  controlDigest: Buffer;
  viewDigest: Buffer;
  viewGrants: Map<string, ComputerViewGrant>;
};

type ComputerSessionAuthorization =
  | { authority: ComputerSessionAuthority; kind: "session" }
  | { authority: ComputerSessionAuthority; kind: "grant"; grant: ComputerViewGrant };

type ComputerSocketData = {
  kind: "computer";
  reference: ComputerSessionReference;
  authorization:
    | { kind: "session"; tokenGeneration: number }
    | { kind: "grant"; grantId: string; expiresAtMs: number };
  targetId: string;
  options: ComputerFrameStreamOptions;
  subscription: ComputerFrameSubscription | null;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
};

type ComputerRfbSocketData = {
  kind: "computer_rfb";
  reference: ComputerSessionReference;
  authorization:
    | { kind: "session"; tokenGeneration: number }
    | { kind: "grant"; grantId: string; expiresAtMs: number };
  targetId: string;
  targetGeneration: string;
  inputAllowed: boolean;
  filter: RfbClientFilter;
  incoming: Promise<void>;
  incomingBytes: number;
  rfbPort: number;
  upstream: Socket | null;
  pending: Uint8Array[];
  pendingBytes: number;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
};

type InteractionSocketData = BrowserSocketData | ComputerSocketData | ComputerRfbSocketData;
type BrowserServer = ReturnType<typeof Bun.serve<InteractionSocketData>>;
type BrowserSocket = Bun.ServerWebSocket<InteractionSocketData>;

/** Seconds a controller connection may stay silent before the server closes it. */
const BROWSER_CONTROL_IDLE_TIMEOUT_SECONDS = 120;
/** The payload of the ping a browser frame socket gets once its subscription
 * is open (the agent's relay pump waits for it). */
const BROWSER_FRAMES_SUBSCRIBED_PING = "opengeni.frames.subscribed";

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

export type BrowserControlServerOptions = {
  supervisor: BrowserSupervisor;
  computerSupervisor?: ComputerSupervisor;
  adminToken: string;
  hostname?: string;
  port?: number;
  allowedOrigins?: readonly string[];
  browserExecutablePath?: string;
  closeSupervisorOnStop?: boolean;
  onUnexpectedError?: (error: unknown, context: ControllerFailureContext) => void;
};

export type ControllerFailureContext = {
  method: string;
  pathname: string;
  /** `driver_failed`: a driver failure with a code-written message, including
   * any failure of a read route's driver call; `unexpected`: any other error,
   * whose message can be any text. */
  kind: "unexpected" | "driver_failed";
};

/** The sessions a control server serves, who may use them and the locks around their life cycle. @internal */
abstract class ControlServerState {
  readonly hostname: string;
  readonly port: number;
  readonly url: string;
  protected readonly supervisor: BrowserSupervisor;
  protected readonly computerSupervisor: ComputerSupervisor | undefined;
  protected readonly adminDigest: Buffer;
  protected readonly allowedOrigins: Set<string>;
  protected readonly browserExecutablePath: string | undefined;
  protected readonly closeSupervisorOnStop: boolean;
  protected readonly onUnexpectedError:
    | ((error: unknown, context: ControllerFailureContext) => void)
    | undefined;
  protected readonly authorities = new Map<string, SessionAuthority>();
  protected readonly computerAuthorities = new Map<string, ComputerSessionAuthority>();
  protected readonly lifecycleTails = new Map<string, Promise<void>>();
  protected readonly sockets = new Set<BrowserSocket>();
  protected readonly server: BrowserServer;
  protected stopPromise: Promise<void> | null = null;
  protected stopping = false;
  protected activeRequests = 0;
  protected settleRequests: (() => void) | null = null;
  protected updateOperation: string | null = null;
  protected readonly producers = new Set<Promise<void>>();
  protected unsettledProducer = false;

  protected constructor(options: BrowserControlServerOptions) {
    this.supervisor = options.supervisor;
    this.computerSupervisor = options.computerSupervisor;
    this.adminDigest = tokenDigest(requireToken(options.adminToken, "admin token"));
    this.allowedOrigins = new Set((options.allowedOrigins ?? []).map(normalizeOrigin));
    if (this.allowedOrigins.size > MAX_ALLOWED_ORIGINS) {
      throw new Error("too many allowed browser origins");
    }
    this.browserExecutablePath = options.browserExecutablePath;
    this.closeSupervisorOnStop = options.closeSupervisorOnStop ?? true;
    this.onUnexpectedError = options.onUnexpectedError;
    const requestedHostname = options.hostname ?? "127.0.0.1";
    this.server = Bun.serve<InteractionSocketData>({
      hostname: requestedHostname,
      port: options.port ?? BROWSER_CONTROL_PORT,
      idleTimeout: BROWSER_CONTROL_IDLE_TIMEOUT_SECONDS,
      maxRequestBodySize: BROWSER_CONTROL_MAX_JSON_BYTES,
      fetch: async (request, server) => await this.handleFetch(request, server),
      websocket: {
        // Frame sockets are server-only. Scoped RFB accepts bounded pixel
        // negotiation and authorized keyboard/pointer messages; clipboard
        // and other control extensions stay outside this transport.
        maxPayloadLength: 1024 * 1024,
        backpressureLimit: 32 * 1024 * 1024,
        closeOnBackpressureLimit: true,
        perMessageDeflate: false,
        open: (socket) => {
          this.onSocketOpen(socket);
        },
        message: (socket, message) => {
          this.onSocketMessage(socket, message);
        },
        close: (socket) => {
          this.onSocketClose(socket);
        },
      },
    });
    this.hostname = requestedHostname;
    if (this.server.port === undefined)
      throw new Error("browser controller did not bind a TCP port");
    this.port = this.server.port;
    const address = requestedHostname === "0.0.0.0" ? "127.0.0.1" : requestedHostname;
    this.url = `http://${formatHost(address)}:${this.port}`;
  }

  protected runtimeIdle(): boolean {
    return this.updateBlockers().length === 0;
  }

  /** Logs each failed attempt of a read route that browserReadResponse
   * answers itself, since those failures never reach the request handler's
   * own report. They come from the driver, so its message head is kept. */
  protected readFailureReporter(request: Request): (error: unknown) => void {
    return (error) => {
      try {
        this.onUnexpectedError?.(error, {
          method: request.method,
          pathname: new URL(request.url).pathname,
          kind: "driver_failed",
        });
      } catch {
        // Diagnostics must never alter the controller response contract.
      }
    };
  }

  protected updateBlockers(): UpdateBlocker[] {
    const blockers = [
      ...this.supervisor.updateBlockers(),
      ...(this.computerSupervisor?.updateBlockers() ?? []),
    ];
    if (this.unsettledProducer) blockers.push({ kind: "controller_cleanup", count: 1 });
    const requests = Math.max(this.activeRequests, this.server.pendingRequests) - 1;
    if (requests > 0) blockers.push({ kind: "controller_request", count: requests });
    if (this.lifecycleTails.size)
      blockers.push({ kind: "controller_lifecycle", count: this.lifecycleTails.size });
    if (this.sockets.size) blockers.push({ kind: "controller_stream", count: this.sockets.size });
    if (this.producers.size)
      blockers.push({ kind: "controller_producer", count: this.producers.size });
    return blockers;
  }

  /** Idle with no browser or computer session at all, retained or not: the
   * controller holds nothing, so its parent may stop it to reclaim memory and
   * start a fresh one when the next session needs it. */
  protected runtimeEmpty(): boolean {
    return (
      this.runtimeIdle() &&
      this.supervisor.isEmpty() &&
      (this.computerSupervisor?.isEmpty() ?? true)
    );
  }

  protected retainProducer(work: Promise<void>): void {
    this.producers.add(work);
    void work
      .catch(() => {
        this.unsettledProducer = true;
      })
      .finally(() => {
        this.producers.delete(work);
      });
  }

  protected requireComputerSupervisor(): ComputerSupervisor {
    if (!this.computerSupervisor) {
      throw new ProtocolError("unsupported", "computer controller is unavailable", 422);
    }
    return this.computerSupervisor;
  }

  protected async addAllowedOrigins(request: Request): Promise<Response> {
    const body = await readJsonObject(request);
    assertOnlyKeys(body, ["origins"]);
    if (
      !Array.isArray(body.origins) ||
      body.origins.length === 0 ||
      body.origins.length > MAX_ALLOWED_ORIGINS
    ) {
      throw new ProtocolError("invalid_action", "origin list size is invalid", 400);
    }
    const origins = body.origins.map((value) => parseOrigin(value));
    const combined = new Set([...this.allowedOrigins, ...origins]);
    if (combined.size > MAX_ALLOWED_ORIGINS) {
      throw new ProtocolError("resource_unavailable", "allowed origin capacity is exhausted", 503);
    }
    for (const origin of origins) this.allowedOrigins.add(origin);
    return success({ origins: [...this.allowedOrigins].sort() });
  }

  protected closeSocket(socket: BrowserSocket, code: number, reason: string): void {
    this.onSocketClose(socket);
    socket.close(code, reason);
  }

  protected requireAdmin(request: Request): void {
    const token = bearerToken(request);
    if (!token || !sameDigest(tokenDigest(token), this.adminDigest)) {
      throw new ProtocolError("permission_denied", "admin authorization is required", 401);
    }
  }

  protected requireSession(
    request: Request,
    browserSessionId: string,
    control: boolean,
  ): SessionAuthority {
    const token = bearerToken(request);
    if (!token) {
      throw new ProtocolError("permission_denied", "session authorization is required", 401);
    }
    return this.authorizeToken(browserSessionId, token, control).authority;
  }

  protected requireComputerSession(
    request: Request,
    computerSessionId: string,
    control: boolean,
  ): ComputerSessionAuthority {
    const token = bearerToken(request);
    if (!token) {
      throw new ProtocolError("permission_denied", "session authorization is required", 401);
    }
    return this.authorizeComputerToken(computerSessionId, token, control).authority;
  }

  protected authorizeToken(
    browserSessionId: string,
    token: string,
    control: boolean,
    allowViewGrant = false,
  ): SessionAuthorization {
    const authority = this.authorities.get(browserSessionId);
    const digest = tokenDigest(token);
    if (!authority) {
      throw new ProtocolError("permission_denied", "session authorization is invalid", 401);
    }
    if (
      sameDigest(digest, authority.controlDigest) ||
      (!control && sameDigest(digest, authority.viewDigest))
    ) {
      return { authority, kind: "session" };
    }
    if (!control && allowViewGrant) {
      this.pruneViewGrants(authority);
      for (const grant of authority.viewGrants.values()) {
        if (sameDigest(digest, grant.digest)) return { authority, kind: "grant", grant };
      }
    }
    throw new ProtocolError("permission_denied", "session authorization is invalid", 401);
  }

  protected authorizeComputerToken(
    computerSessionId: string,
    token: string,
    control: boolean,
    allowViewGrant = false,
  ): ComputerSessionAuthorization {
    const authority = this.computerAuthorities.get(computerSessionId);
    const digest = tokenDigest(token);
    if (!authority) {
      throw new ProtocolError("permission_denied", "session authorization is invalid", 401);
    }
    if (
      sameDigest(digest, authority.controlDigest) ||
      (!control && sameDigest(digest, authority.viewDigest))
    ) {
      return { authority, kind: "session" };
    }
    if (!control && allowViewGrant) {
      this.pruneViewGrants(authority);
      for (const grant of authority.viewGrants.values()) {
        if (sameDigest(digest, grant.digest)) return { authority, kind: "grant", grant };
      }
    }
    throw new ProtocolError("permission_denied", "session authorization is invalid", 401);
  }

  protected pruneViewGrants(authority: { viewGrants: Map<string, ViewGrant> }): void {
    const now = Date.now();
    for (const [grantId, grant] of authority.viewGrants) {
      if (grant.expiresAtMs <= now) authority.viewGrants.delete(grantId);
    }
  }

  protected closeSessionSockets(browserSessionId: string, code: number, reason: string): void {
    this.closeResourceSockets("browser", browserSessionId, code, reason);
  }

  protected closeResourceSockets(
    kind: "browser" | "computer",
    resourceId: string,
    code: number,
    reason: string,
  ): void {
    for (const socket of [...this.sockets]) {
      const matches =
        (socket.data.kind === kind ||
          (kind === "computer" && socket.data.kind === "computer_rfb")) &&
        (socket.data.kind === "browser"
          ? socket.data.reference.browserSessionId === resourceId
          : socket.data.reference.computerSessionId === resourceId);
      if (matches) {
        this.closeSocket(socket, code, reason);
      }
    }
  }

  protected async withLifecycleLock<T>(
    browserSessionId: string,
    callback: () => Promise<T>,
  ): Promise<T> {
    const previous = this.lifecycleTails.get(browserSessionId) ?? Promise.resolve();
    const result = previous.then(callback, callback);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.lifecycleTails.set(browserSessionId, tail);
    try {
      return await result;
    } finally {
      if (this.lifecycleTails.get(browserSessionId) === tail) {
        this.lifecycleTails.delete(browserSessionId);
      }
    }
  }

  protected preflight(request: Request): Response {
    if (!request.headers.get("access-control-request-method")) {
      throw new ProtocolError("invalid_action", "invalid preflight request", 400);
    }
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-headers": "authorization, content-type",
        "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
        "access-control-max-age": "600",
      },
    });
  }

  protected withCors(response: Response, origin: string | null): Response {
    response.headers.set("cache-control", response.headers.get("cache-control") ?? "no-store");
    response.headers.set("x-content-type-options", "nosniff");
    if (origin) {
      response.headers.set("access-control-allow-origin", origin);
      response.headers.append("vary", "Origin");
    }
    return response;
  }
  protected abstract handleFetch(
    request: Request,
    server: BrowserServer,
  ): Promise<Response | undefined>;
  protected abstract onSocketOpen(socket: BrowserSocket): void;
  protected abstract onSocketMessage(socket: BrowserSocket, message: string | Buffer): void;
  protected abstract onSocketClose(socket: BrowserSocket): void;
}

/** Live frames and remote-screen connections. @internal */
abstract class ControlServerSockets extends ControlServerState {
  protected upgradeFrames(
    request: Request,
    server: BrowserServer,
    browserSessionId: string,
    targetId: string,
    url: URL,
  ): Response | undefined {
    const protocols = (request.headers.get("sec-websocket-protocol") ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    if (!protocols.includes(BROWSER_CONTROL_WEBSOCKET_PROTOCOL)) {
      throw new ProtocolError("invalid_action", "browser frame protocol is required", 426);
    }
    const bearerProtocols = protocols.filter((value) =>
      value.startsWith(BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX),
    );
    if (bearerProtocols.length !== 1) {
      throw new ProtocolError("permission_denied", "frame stream authorization is required", 401);
    }
    const token = requireToken(
      bearerProtocols[0]!.slice(BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX.length),
      "frame stream token",
    );
    const authorization = this.authorizeToken(browserSessionId, token, false, true);
    const authority = authorization.authority;
    const options: BrowserFrameStreamOptions = {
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
      ...(url.searchParams.has("everyNthFrame")
        ? {
            everyNthFrame: parseInteger(
              url.searchParams.get("everyNthFrame"),
              "everyNthFrame",
              1,
              60,
            ),
          }
        : {}),
    };
    const upgraded = server.upgrade(request, {
      data: {
        kind: "browser",
        reference: binding(authority),
        authorization:
          authorization.kind === "session"
            ? { kind: "session", tokenGeneration: authority.tokenGeneration }
            : {
                kind: "grant",
                grantId: authorization.grant.id,
                expiresAtMs: authorization.grant.expiresAtMs,
              },
        targetId: requireOpaqueId(targetId, "target id"),
        options,
        subscription: null,
        expiryTimer: null,
        closed: false,
        openedAt: Date.now(),
        framesSent: 0,
        lastSentAt: null,
      },
      headers: { "sec-websocket-protocol": BROWSER_CONTROL_WEBSOCKET_PROTOCOL },
    });
    if (!upgraded) {
      throw new ProtocolError("resource_unavailable", "frame stream upgrade failed", 503, true);
    }
    return undefined;
  }

  protected upgradeComputerFrames(
    request: Request,
    server: BrowserServer,
    computerSessionId: string,
    targetId: string,
    url: URL,
  ): Response | undefined {
    const protocols = (request.headers.get("sec-websocket-protocol") ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    if (!protocols.includes(COMPUTER_CONTROL_WEBSOCKET_PROTOCOL)) {
      throw new ProtocolError("invalid_action", "computer frame protocol is required", 426);
    }
    const bearerProtocols = protocols.filter((value) =>
      value.startsWith(BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX),
    );
    if (bearerProtocols.length !== 1) {
      throw new ProtocolError("permission_denied", "frame stream authorization is required", 401);
    }
    const token = requireToken(
      bearerProtocols[0]!.slice(BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX.length),
      "frame stream token",
    );
    const authorization = this.authorizeComputerToken(computerSessionId, token, false, true);
    const authority = authorization.authority;
    const options: ComputerFrameStreamOptions = {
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
      ...(url.searchParams.has("everyNthFrame")
        ? {
            everyNthFrame: parseInteger(
              url.searchParams.get("everyNthFrame"),
              "everyNthFrame",
              1,
              60,
            ),
          }
        : {}),
    };
    const upgraded = server.upgrade(request, {
      data: {
        kind: "computer",
        reference: computerBinding(authority),
        authorization:
          authorization.kind === "session"
            ? { kind: "session", tokenGeneration: authority.tokenGeneration }
            : {
                kind: "grant",
                grantId: authorization.grant.id,
                expiresAtMs: authorization.grant.expiresAtMs,
              },
        targetId: requireOpaqueId(targetId, "target id"),
        options,
        subscription: null,
        expiryTimer: null,
        closed: false,
      },
      headers: {
        "sec-websocket-protocol": COMPUTER_CONTROL_WEBSOCKET_PROTOCOL,
      },
    });
    if (!upgraded) {
      throw new ProtocolError("resource_unavailable", "frame stream upgrade failed", 503, true);
    }
    return undefined;
  }

  protected async upgradeComputerRfb(
    request: Request,
    server: BrowserServer,
    computerSessionId: string,
    targetId: string,
  ): Promise<Response | undefined> {
    const protocols = (request.headers.get("sec-websocket-protocol") ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    if (!protocols.includes("binary") || !protocols.includes(COMPUTER_RFB_WEBSOCKET_PROTOCOL)) {
      throw new ProtocolError("invalid_action", "computer RFB protocol is required", 426);
    }
    const bearerProtocols = protocols.filter((value) =>
      value.startsWith(BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX),
    );
    if (bearerProtocols.length !== 1) {
      throw new ProtocolError("permission_denied", "RFB authorization is required", 401);
    }
    const token = requireToken(
      bearerProtocols[0]!.slice(BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX.length),
      "RFB stream token",
    );
    const authorization = this.authorizeComputerToken(computerSessionId, token, false, true);
    const authority = authorization.authority;
    const reference = computerBinding(authority);
    const boundedTargetId = requireOpaqueId(targetId, "computer target id");
    const supervisor = this.computerSupervisor;
    if (!supervisor) {
      throw new ProtocolError("unsupported", "computer controller is unavailable", 422);
    }
    const scope = authorization.kind === "grant" ? authorization.grant.rfbScope : null;
    if (scope && scope.targetId !== boundedTargetId) {
      throw new ProtocolError("permission_denied", "RFB grant targets another screen", 401);
    }
    const target = (await supervisor.listTargets(reference)).find(
      (candidate) => candidate.id === boundedTargetId,
    );
    if (!target) throw new ProtocolError("target_not_found", "RFB screen is unavailable", 404);
    const targetGeneration = scope?.targetGeneration ?? target.targetGeneration;
    const inputAllowed = scope?.inputAllowed === true;
    const rfbPort = await supervisor.rfbPort(reference, boundedTargetId, {
      targetGeneration,
      inputAllowed,
    });
    const upgraded = server.upgrade(request, {
      data: {
        kind: "computer_rfb",
        reference,
        authorization:
          authorization.kind === "session"
            ? { kind: "session", tokenGeneration: authority.tokenGeneration }
            : {
                kind: "grant",
                grantId: authorization.grant.id,
                expiresAtMs: authorization.grant.expiresAtMs,
              },
        targetId: boundedTargetId,
        targetGeneration,
        inputAllowed,
        filter: new RfbClientFilter(inputAllowed),
        incoming: Promise.resolve(),
        incomingBytes: 0,
        rfbPort,
        upstream: null,
        pending: [],
        pendingBytes: 0,
        expiryTimer: null,
        closed: false,
      },
      // noVNC's Websock requires the conventional `binary` selection. The
      // additional requested protocols carry our version and scoped grant.
      headers: { "sec-websocket-protocol": "binary" },
    });
    if (!upgraded) {
      throw new ProtocolError("resource_unavailable", "RFB stream upgrade failed", 503, true);
    }
    return undefined;
  }

  protected onSocketOpen(socket: BrowserSocket): void {
    this.sockets.add(socket);
    const authority =
      socket.data.kind === "browser"
        ? this.authorities.get(socket.data.reference.browserSessionId)
        : this.computerAuthorities.get(socket.data.reference.computerSessionId);
    if (
      !authority ||
      authority.controllerGeneration !== socket.data.reference.controllerGeneration
    ) {
      socket.close(1008, "authorization is stale");
      return;
    }
    if (socket.data.authorization.kind === "session") {
      if (authority.tokenGeneration !== socket.data.authorization.tokenGeneration) {
        socket.close(1008, "authorization is stale");
        return;
      }
    } else {
      this.pruneViewGrants(authority);
      const grant = authority.viewGrants.get(socket.data.authorization.grantId);
      if (!grant || grant.expiresAtMs !== socket.data.authorization.expiresAtMs) {
        socket.close(1008, "authorization is stale");
        return;
      }
      const remainingMs = grant.expiresAtMs - Date.now();
      if (remainingMs <= 0) {
        socket.close(1008, "authorization expired");
        return;
      }
      socket.data.expiryTimer = setTimeout(() => {
        if (!socket.data.closed) this.closeSocket(socket, 1008, "authorization expired");
      }, remainingMs);
    }
    if (socket.data.kind === "computer_rfb") {
      this.retainProducer(this.openComputerRfb(socket));
    } else {
      this.retainProducer(this.pumpFrames(socket));
    }
  }

  protected onSocketMessage(socket: BrowserSocket, message: string | Buffer): void {
    const data = socket.data;
    if (data.kind !== "computer_rfb") {
      socket.close(1003, "frame stream is server-only");
      return;
    }
    if (typeof message === "string") {
      this.closeSocket(socket, 1003, "RFB requires binary messages");
      return;
    }
    if (data.closed) return;
    if (
      data.incomingBytes +
        data.pendingBytes +
        (data.upstream?.writableLength ?? 0) +
        message.byteLength >
      MAX_RFB_INPUT_BUFFER_BYTES
    ) {
      this.closeSocket(socket, 1009, "RFB input buffer exceeded");
      return;
    }
    // Own Bun's reusable receive buffer before asynchronous native validation.
    const bytes = new Uint8Array(message.buffer, message.byteOffset, message.byteLength).slice();
    data.incomingBytes += bytes.byteLength;
    data.incoming = data.incoming.then(async () => {
      try {
        if (data.closed) return;
        await this.validateComputerRfb(socket);
        const messages = data.filter.accept(bytes);
        if (messages.length === 0) return;
        const parsed = Buffer.concat(messages);
        if (data.upstream && !data.upstream.destroyed && !data.upstream.connecting) {
          data.upstream.write(parsed);
        } else {
          data.pending.push(parsed);
          data.pendingBytes += parsed.byteLength;
        }
      } catch {
        this.closeSocket(socket, 1008, "RFB input or authorization is not permitted");
      } finally {
        data.incomingBytes -= bytes.byteLength;
      }
    });
    this.retainProducer(data.incoming);
  }

  private async validateComputerRfb(socket: BrowserSocket): Promise<void> {
    const data = socket.data;
    if (data.kind !== "computer_rfb" || data.closed) throw new Error("RFB socket is closed");
    const validateAuthority = () => {
      const authority = this.computerAuthorities.get(data.reference.computerSessionId);
      if (!authority || authority.controllerGeneration !== data.reference.controllerGeneration)
        throw new Error("RFB controller is stale");
      if (data.authorization.kind === "session") {
        if (authority.tokenGeneration !== data.authorization.tokenGeneration || data.inputAllowed)
          throw new Error("RFB session authority is stale");
      } else {
        const grant = authority.viewGrants.get(data.authorization.grantId);
        if (
          !grant ||
          grant.expiresAtMs !== data.authorization.expiresAtMs ||
          grant.expiresAtMs <= Date.now()
        )
          throw new Error("RFB grant is stale");
        if (
          grant.rfbScope &&
          (grant.rfbScope.targetId !== data.targetId ||
            grant.rfbScope.targetGeneration !== data.targetGeneration ||
            grant.rfbScope.inputAllowed !== data.inputAllowed)
        )
          throw new Error("RFB scope changed");
        if (!grant.rfbScope && data.inputAllowed) throw new Error("RFB input scope is absent");
      }
    };
    validateAuthority();
    const port = await this.computerSupervisor!.rfbPort(data.reference, data.targetId, {
      targetGeneration: data.targetGeneration,
      inputAllowed: data.inputAllowed,
    });
    validateAuthority();
    if (data.closed || port !== data.rfbPort) throw new Error("RFB seat changed");
  }

  private async openComputerRfb(socket: BrowserSocket): Promise<void> {
    const data = socket.data;
    if (data.kind !== "computer_rfb") return;
    try {
      await this.validateComputerRfb(socket);
    } catch {
      this.closeSocket(socket, 1008, "RFB authorization is stale");
      return;
    }
    const upstream = connect({ host: "127.0.0.1", port: data.rfbPort });
    data.upstream = upstream;
    upstream.setNoDelay(true);
    upstream.once("connect", () => {
      if (data.closed) {
        upstream.destroy();
        return;
      }
      data.incoming = data.incoming.then(async () => {
        try {
          for (const pending of data.pending) {
            await this.validateComputerRfb(socket);
            upstream.write(pending);
          }
          data.pending = [];
          data.pendingBytes = 0;
        } catch {
          this.closeSocket(socket, 1008, "RFB authorization is stale");
        }
      });
      this.retainProducer(data.incoming);
    });
    upstream.on("data", (chunk) => {
      if (data.closed) return;
      if (socket.send(chunk, false) === 0) {
        // x11vnc is request-driven and a raw 1440x900 response is bounded well
        // below the websocket queue limit. Bun's negative result means it
        // accepted the message under backpressure; pausing the producer there
        // can deadlock in the middle of one framebuffer rectangle because Bun
        // does not guarantee another drain callback for this bridge. A zero
        // result means bytes were actually dropped, so fail rather than expose
        // a silently truncated RFB stream.
        socket.close(1011, "RFB stream dropped output");
      }
    });
    upstream.once("error", () => {
      if (!data.closed) socket.close(1011, "RFB stream unavailable");
    });
    upstream.once("close", () => {
      if (!data.closed) socket.close(1000, "RFB stream closed");
    });
  }

  /** The session's frame streams and the live views reading them, so the
   * caller can record why a view stopped getting frames. States, counts and
   * times only: no page content. */
  protected frameHealth(reference: BrowserSessionReference) {
    const now = Date.now();
    const sockets = [...this.sockets].flatMap((socket) => {
      const data = socket.data;
      if (
        data.kind !== "browser" ||
        data.closed ||
        data.reference.browserSessionId !== reference.browserSessionId ||
        data.reference.controllerGeneration !== reference.controllerGeneration
      ) {
        return [];
      }
      return [
        {
          targetId: data.targetId,
          ageMs: now - data.openedAt,
          subscribed: data.subscription !== null,
          framesSent: data.framesSent,
          sinceLastSentMs: data.lastSentAt === null ? null : now - data.lastSentAt,
          bufferedBytes: socket.getBufferedAmount(),
        },
      ];
    });
    const health = this.supervisor.frameStreamHealth(reference);
    return {
      browserSessionId: reference.browserSessionId,
      controllerGeneration: reference.controllerGeneration,
      windowParking: health?.windowParking ?? null,
      streams: health?.streams ?? [],
      sockets,
    };
  }

  protected onSocketClose(socket: BrowserSocket): void {
    if (socket.data.closed) return;
    socket.data.closed = true;
    if (socket.data.expiryTimer) clearTimeout(socket.data.expiryTimer);
    socket.data.expiryTimer = null;
    this.sockets.delete(socket);
    if (socket.data.kind === "computer_rfb") {
      const upstream = socket.data.upstream;
      if (upstream && !upstream.closed) {
        this.retainProducer(
          new Promise<void>((resolve) => {
            upstream.once("close", () => resolve());
          }),
        );
      }
      upstream?.destroy();
      socket.data.upstream = null;
      socket.data.pending = [];
      socket.data.pendingBytes = 0;
    } else {
      const closing = socket.data.subscription?.close();
      if (closing) this.retainProducer(closing);
    }
  }

  private async pumpFrames(socket: BrowserSocket): Promise<void> {
    if (socket.data.kind === "browser") {
      await this.pumpBrowserFrames(socket);
    } else {
      await this.pumpComputerFrames(socket);
    }
  }

  private async pumpBrowserFrames(socket: BrowserSocket): Promise<void> {
    const data = socket.data;
    if (data.kind !== "browser") return;
    console.info(
      JSON.stringify({
        event: "browser.frame.socket.open",
        browserSessionId: data.reference.browserSessionId,
        targetId: data.targetId,
        at: new Date().toISOString(),
      }),
    );
    try {
      const subscription = await this.supervisor.subscribeFrames(
        data.reference,
        data.targetId,
        data.options,
      );
      if (data.closed) {
        await subscription.close();
        return;
      }
      data.subscription = subscription;
      // Tells a relaying agent the stream is open before its first frame,
      // which a page busy when its view opens sends only once it answers.
      // A viewer's WebSocket answers it on its own.
      socket.ping(BROWSER_FRAMES_SUBSCRIBED_PING);
      let sent = 0;
      for await (const frame of subscription) {
        if (data.closed) break;
        // Bun returns -1 when it queued the frame under backpressure. The
        // socket's 32 MiB backpressure limit bounds a genuinely slow viewer.
        if (socket.send(encodeBrowserFrameMessage(frame), false) === 0) {
          socket.close(1013, "frame consumer is too slow");
          break;
        }
        sent += 1;
        data.framesSent = sent;
        data.lastSentAt = Date.now();
        if (sent === 1) {
          console.info(
            JSON.stringify({
              event: "browser.frame.socket.first_sent",
              browserSessionId: data.reference.browserSessionId,
              targetId: data.targetId,
              sequence: frame.sequence,
              bytes: frame.data.byteLength,
              at: new Date().toISOString(),
            }),
          );
        }
      }
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "browser.frame.socket.failed",
          browserSessionId: data.reference.browserSessionId,
          targetId: data.targetId,
          error: errorMessage(error),
          at: new Date().toISOString(),
        }),
      );
      if (!data.closed) socket.close(1011, frameStreamCloseReason(error));
    } finally {
      await data.subscription?.close();
      data.subscription = null;
    }
  }

  private async pumpComputerFrames(socket: BrowserSocket): Promise<void> {
    const data = socket.data;
    if (data.kind !== "computer") return;
    const supervisor = this.computerSupervisor;
    if (!supervisor) {
      socket.close(1011, "computer controller unavailable");
      return;
    }
    try {
      const subscription = await supervisor.subscribeFrames(
        data.reference,
        data.targetId,
        data.options,
      );
      if (data.closed) {
        await subscription.close();
        return;
      }
      data.subscription = subscription;
      for await (const frame of subscription) {
        if (data.closed) break;
        // A -1 frame is queued, not dropped. Keep the producer alive so the
        // relay can receive it when the socket drains.
        if (socket.send(encodeComputerFrameMessage(frame), false) === 0) {
          socket.close(1013, "frame consumer is too slow");
          break;
        }
      }
    } catch (error) {
      if (!data.closed) socket.close(1011, frameStreamCloseReason(error));
    } finally {
      await data.subscription?.close();
      data.subscription = null;
    }
  }
}

/** Creating and ending sessions, handing over working copies and issuing view grants. @internal */
abstract class ControlServerSessions extends ControlServerSockets {
  protected async createSession(request: Request): Promise<Response> {
    const body = parseCreateSession(await readJsonObject(request));
    const acceptsNoObservation =
      new URL(request.url).searchParams.get(BROWSER_SESSION_NO_OBSERVATION_PARAMETER) === "1";
    try {
      return await this.withLifecycleLock(body.browserSessionId, async () => {
        const controlDigest = tokenDigest(body.controlToken);
        const viewDigest = tokenDigest(body.viewToken);
        const current = this.authorities.get(body.browserSessionId);
        if (current) {
          if (current.controllerGeneration !== body.controllerGeneration) {
            throw new ProtocolError(
              "controller_stale",
              "browser session belongs to another controller generation",
              409,
            );
          }
          if (body.tokenGeneration < current.tokenGeneration) {
            throw new ProtocolError("controller_stale", "session token generation is stale", 409);
          }
          if (
            body.tokenGeneration === current.tokenGeneration &&
            (!sameDigest(controlDigest, current.controlDigest) ||
              !sameDigest(viewDigest, current.viewDigest))
          ) {
            throw new ProtocolError(
              "operation_conflict",
              "session token generation is already bound",
              409,
            );
          }
        }
        const sessionOptions: BrowserSupervisorSessionOptions = {
          browserSessionId: body.browserSessionId,
          controllerGeneration: body.controllerGeneration,
          headed: body.headed,
          ...(body.recoverExistingWorkingDirectory
            ? { recoverExistingWorkingDirectory: true }
            : {}),
          workingRuntimeAuthority: {
            tokenGeneration: body.tokenGeneration,
            placementDigest: this.adminDigest.toString("hex"),
            controlDigest: controlDigest.toString("hex"),
            viewDigest: viewDigest.toString("hex"),
          },
          ...(body.initialUrl ? { initialUrl: body.initialUrl } : {}),
          ...(body.restore ? { restore: body.restore } : {}),
          ...(body.transport ? { transport: body.transport } : {}),
          ...(body.networkRoute ? { networkRoute: body.networkRoute } : {}),
          ...(body.linkedComputer ? { linkedComputer: body.linkedComputer } : {}),
          ...(body.linkedComputer && body.transport?.kind !== "attached_chrome"
            ? {
                launchEnvironment: this.requireComputerSupervisor().launchEnvironment(
                  body.linkedComputer,
                ),
              }
            : {}),
          ...(this.browserExecutablePath
            ? { browserExecutablePath: this.browserExecutablePath }
            : {}),
        };
        const created = await this.supervisor.createSession(sessionOptions, {
          acceptsNoObservation,
        });
        // The tab inventory rides along so the caller can show the opened
        // browser without another round trip. It is a read-only convenience:
        // a failed listing leaves the created session intact.
        const targets = await this.supervisor
          .listTargets({
            browserSessionId: created.browserSessionId,
            controllerGeneration: created.controllerGeneration,
          })
          .catch(() => null);
        const rotated = current && body.tokenGeneration > current.tokenGeneration;
        this.authorities.set(body.browserSessionId, {
          browserSessionId: body.browserSessionId,
          controllerGeneration: body.controllerGeneration,
          tokenGeneration: body.tokenGeneration,
          controlDigest,
          viewDigest,
          viewGrants: rotated ? new Map() : (current?.viewGrants ?? new Map()),
        });
        if (rotated) this.closeSessionSockets(body.browserSessionId, 1008, "authorization rotated");
        return success(targets ? { ...created, targets } : created, current ? 200 : 201);
      });
    } finally {
      body.restore?.dataKey.fill(0);
      body.restore?.aad.fill(0);
    }
  }

  /** The exact controller authority a working-copy request claims. It must be
   * the authority the copy's receipt recorded; a different live authority for
   * this browser on this controller refuses the request. */
  private workingCopyAuthority(
    browserSessionId: string,
    body: Record<string, unknown>,
  ): BrowserWorkingCopyAuthorityInput {
    const controllerGeneration = requireGeneration(body.controllerGeneration);
    const tokenGeneration = requireInteger(
      body.tokenGeneration,
      "tokenGeneration",
      1,
      MAX_TOKEN_GENERATION,
    );
    const controlDigest = tokenDigest(requireToken(body.controlToken, "controlToken"));
    const viewDigest = tokenDigest(requireToken(body.viewToken, "viewToken"));
    const current = this.authorities.get(browserSessionId);
    if (current && current.controllerGeneration !== controllerGeneration) {
      throw new ProtocolError(
        "controller_stale",
        "browser session belongs to another controller generation",
        409,
      );
    }
    return {
      browserSessionId,
      controllerGeneration,
      authority: {
        tokenGeneration,
        placementDigest: this.adminDigest.toString("hex"),
        controlDigest: controlDigest.toString("hex"),
        viewDigest: viewDigest.toString("hex"),
      },
    };
  }

  protected async inspectWorkingCopy(browserSessionId: string, request: Request) {
    const body = await readJsonObject(request);
    assertOnlyKeys(body, ["controllerGeneration", "tokenGeneration", "controlToken", "viewToken"]);
    const input = this.workingCopyAuthority(browserSessionId, body);
    return await this.withLifecycleLock(browserSessionId, async () =>
      success(await this.supervisor.inspectWorkingCopy(input)),
    );
  }

  protected async adoptWorkingCopy(browserSessionId: string, request: Request) {
    const body = await readJsonObject(request);
    assertOnlyKeys(body, [
      "controllerGeneration",
      "tokenGeneration",
      "controlToken",
      "viewToken",
      "operationId",
      "manifestDigest",
    ]);
    const input = this.workingCopyAuthority(browserSessionId, body);
    const operationId = requireUuid(body.operationId, "adoption operation id");
    if (typeof body.manifestDigest !== "string" || !/^[0-9a-f]{64}$/u.test(body.manifestDigest)) {
      throw new ProtocolError("invalid_action", "manifestDigest must be a sha256 hex digest", 400);
    }
    const manifestDigest = body.manifestDigest;
    return await this.withLifecycleLock(browserSessionId, async () =>
      success(await this.supervisor.adoptWorkingCopy({ ...input, operationId, manifestDigest })),
    );
  }

  protected async revertWorkingCopyAdoption(
    browserSessionId: string,
    operationId: string,
    request: Request,
  ) {
    const body = await readJsonObject(request);
    assertOnlyKeys(body, ["controllerGeneration", "tokenGeneration", "controlToken", "viewToken"]);
    const input = this.workingCopyAuthority(browserSessionId, body);
    return await this.withLifecycleLock(browserSessionId, async () =>
      success(await this.supervisor.revertWorkingCopyAdoption({ ...input, operationId })),
    );
  }

  protected async createComputerSession(request: Request): Promise<Response> {
    const supervisor = this.computerSupervisor;
    if (!supervisor)
      throw new ProtocolError("unsupported", "computer controller is unavailable", 422);
    const body = parseCreateComputerSession(await readJsonObject(request));
    return await this.withLifecycleLock(`computer:${body.computerSessionId}`, async () => {
      const controlDigest = tokenDigest(body.controlToken);
      const viewDigest = tokenDigest(body.viewToken);
      const current = this.computerAuthorities.get(body.computerSessionId);
      if (current) {
        if (current.controllerGeneration !== body.controllerGeneration) {
          throw new ProtocolError(
            "controller_stale",
            "computer session belongs to another controller generation",
            409,
          );
        }
        if (body.tokenGeneration < current.tokenGeneration) {
          throw new ProtocolError("controller_stale", "session token generation is stale", 409);
        }
        if (
          body.tokenGeneration === current.tokenGeneration &&
          (!sameDigest(controlDigest, current.controlDigest) ||
            !sameDigest(viewDigest, current.viewDigest))
        ) {
          throw new ProtocolError(
            "operation_conflict",
            "session token generation is already bound",
            409,
          );
        }
      }
      const sessionOptions: ComputerSupervisorSessionOptions = {
        computerSessionId: body.computerSessionId,
        controllerGeneration: body.controllerGeneration,
        ...(body.cursorIdentity ? { cursorIdentity: body.cursorIdentity } : {}),
      };
      const created = await supervisor.createSession(sessionOptions);
      const rotated = current && body.tokenGeneration > current.tokenGeneration;
      this.computerAuthorities.set(body.computerSessionId, {
        computerSessionId: body.computerSessionId,
        controllerGeneration: body.controllerGeneration,
        tokenGeneration: body.tokenGeneration,
        controlDigest,
        viewDigest,
        viewGrants: rotated ? new Map() : (current?.viewGrants ?? new Map()),
      });
      if (rotated) {
        this.closeResourceSockets(
          "computer",
          body.computerSessionId,
          1008,
          "authorization rotated",
        );
      }
      return success(created, current ? 200 : 201);
    });
  }

  protected async createViewGrant(browserSessionId: string, request: Request): Promise<Response> {
    const body = await readJsonObject(request);
    assertOnlyKeys(body, ["grantId", "controllerGeneration", "token", "expiresAt"]);
    const grantId = requireUuid(body.grantId, "view grant id");
    const controllerGeneration = requireGeneration(body.controllerGeneration);
    const token = requireToken(body.token, "view grant token");
    const expiresAt = requireFutureTimestamp(body.expiresAt, "view grant expiry");
    return await this.withLifecycleLock(browserSessionId, async () => {
      const authority = this.authorities.get(browserSessionId);
      if (!authority) {
        throw new ProtocolError("resource_not_found", "browser session not found", 404);
      }
      if (authority.controllerGeneration !== controllerGeneration) {
        throw new ProtocolError("controller_stale", "browser controller generation is stale", 409);
      }
      const reference = {
        browserSessionId,
        controllerGeneration,
      };
      const capabilities = {
        ...(this.supervisor.supportsFencedInputBatches(reference)
          ? { fencedInputBatches: true as const }
          : {}),
        ...(this.supervisor.supportsFocusedInputObservations(reference)
          ? { focusedInputObservations: true as const }
          : {}),
      };
      this.pruneViewGrants(authority);
      const digest = tokenDigest(token);
      const current = authority.viewGrants.get(grantId);
      if (current) {
        if (!sameDigest(current.digest, digest) || current.expiresAt !== expiresAt.value) {
          throw new ProtocolError("operation_conflict", "view grant id is already bound", 409);
        }
        return success({ grantId, expiresAt: current.expiresAt, ...capabilities });
      }
      if (authority.viewGrants.size >= MAX_VIEW_GRANTS_PER_SESSION) {
        throw new ProtocolError(
          "resource_unavailable",
          "active view grant capacity is exhausted",
          503,
        );
      }
      authority.viewGrants.set(grantId, {
        id: grantId,
        digest,
        expiresAt: expiresAt.value,
        expiresAtMs: expiresAt.milliseconds,
      });
      return success({ grantId, expiresAt: expiresAt.value, ...capabilities }, 201);
    });
  }

  protected async createComputerViewGrant(
    computerSessionId: string,
    request: Request,
  ): Promise<Response> {
    const body = await readJsonObject(request);
    assertOnlyKeys(body, [
      "grantId",
      "controllerGeneration",
      "token",
      "expiresAt",
      "targetId",
      "targetGeneration",
      "inputAllowed",
    ]);
    const grantId = requireUuid(body.grantId, "view grant id");
    const controllerGeneration = requireGeneration(body.controllerGeneration);
    const token = requireToken(body.token, "view grant token");
    const expiresAt = requireFutureTimestamp(body.expiresAt, "view grant expiry");
    const hasScope =
      body.targetId !== undefined ||
      body.targetGeneration !== undefined ||
      body.inputAllowed !== undefined;
    const rfbScope = hasScope
      ? {
          targetId: requireOpaqueId(body.targetId, "RFB target id"),
          targetGeneration: requireGeneration(body.targetGeneration),
          inputAllowed: requireBoolean(body.inputAllowed, "RFB input scope"),
        }
      : null;
    return await this.withLifecycleLock(`computer:${computerSessionId}`, async () => {
      const authority = this.computerAuthorities.get(computerSessionId);
      if (!authority) {
        throw new ProtocolError("resource_not_found", "computer session not found", 404);
      }
      if (authority.controllerGeneration !== controllerGeneration) {
        throw new ProtocolError("controller_stale", "computer controller generation is stale", 409);
      }
      if (rfbScope) {
        await this.computerSupervisor!.rfbPort(
          computerBinding(authority),
          rfbScope.targetId,
          rfbScope,
        );
      }
      this.pruneViewGrants(authority);
      const digest = tokenDigest(token);
      const current = authority.viewGrants.get(grantId);
      if (current) {
        if (!sameDigest(current.digest, digest) || current.expiresAt !== expiresAt.value) {
          throw new ProtocolError("operation_conflict", "view grant id is already bound", 409);
        }
        if (rfbScope) {
          if (current.rfbScope !== null && !sameRfbScope(current.rfbScope, rfbScope)) {
            throw new ProtocolError("operation_conflict", "RFB grant scope is already bound", 409);
          }
          current.rfbScope = rfbScope;
        }
        return success({
          grantId,
          expiresAt: current.expiresAt,
          scopedRfbInput: true,
          ...(current.rfbScope ?? {}),
        });
      }
      if (authority.viewGrants.size >= MAX_VIEW_GRANTS_PER_SESSION) {
        throw new ProtocolError(
          "resource_unavailable",
          "active view grant capacity is exhausted",
          503,
        );
      }
      authority.viewGrants.set(grantId, {
        id: grantId,
        digest,
        expiresAt: expiresAt.value,
        expiresAtMs: expiresAt.milliseconds,
        rfbScope,
      });
      return success(
        { grantId, expiresAt: expiresAt.value, scopedRfbInput: true, ...(rfbScope ?? {}) },
        201,
      );
    });
  }

  protected async captureState(browserSessionId: string, request: Request): Promise<Response> {
    const body = parseStateCapture(await readJsonObject(request), browserSessionId);
    try {
      return await this.withLifecycleLock(browserSessionId, async () =>
        success(await this.supervisor.captureState(body)),
      );
    } finally {
      body.dataKey.fill(0);
      body.aad.fill(0);
    }
  }

  protected async endSession(browserSessionId: string, request: Request): Promise<Response> {
    const body = await readJsonObject(request);
    assertOnlyKeys(body, [
      "controllerGeneration",
      "removeState",
      "discardWorkingRuntime",
      "setAsideInterruptedLaunch",
    ]);
    const controllerGeneration = requireGeneration(body.controllerGeneration);
    const removeState = requireBoolean(body.removeState, "removeState");
    const discardWorkingRuntime =
      body.discardWorkingRuntime === undefined
        ? false
        : requireBoolean(body.discardWorkingRuntime, "discardWorkingRuntime");
    const setAsideInterruptedLaunch =
      body.setAsideInterruptedLaunch === undefined
        ? false
        : requireBoolean(body.setAsideInterruptedLaunch, "setAsideInterruptedLaunch");
    return await this.withLifecycleLock(browserSessionId, async () => {
      await this.supervisor.endSession(
        { browserSessionId, controllerGeneration },
        { removeState, discardWorkingRuntime, setAsideInterruptedLaunch },
      );
      // Validate and complete the bound lifecycle transition before disrupting
      // viewers. A stale admin lifecycle request must not close a live session.
      this.closeSessionSockets(browserSessionId, 1001, "browser session ended");
      const authority = this.authorities.get(browserSessionId);
      if (authority?.controllerGeneration === controllerGeneration) {
        this.authorities.delete(browserSessionId);
      }
      return success({ ended: true });
    });
  }

  protected async endComputerSession(
    computerSessionId: string,
    request: Request,
  ): Promise<Response> {
    const supervisor = this.computerSupervisor;
    if (!supervisor)
      throw new ProtocolError("unsupported", "computer controller is unavailable", 422);
    const body = await readJsonObject(request);
    assertOnlyKeys(body, ["controllerGeneration", "removeState"]);
    const controllerGeneration = requireGeneration(body.controllerGeneration);
    const removeState = requireBoolean(body.removeState, "removeState");
    return await this.withLifecycleLock(`computer:${computerSessionId}`, async () => {
      await supervisor.endSession({ computerSessionId, controllerGeneration }, { removeState });
      this.closeResourceSockets("computer", computerSessionId, 1001, "computer session ended");
      const authority = this.computerAuthorities.get(computerSessionId);
      if (authority?.controllerGeneration === controllerGeneration) {
        this.computerAuthorities.delete(computerSessionId);
      }
      return success({ ended: true });
    });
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
      const response = await this.supervisor.passkeySync(sync.data);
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

function frameStreamCloseReason(error: unknown): string {
  const detail = error instanceof Error ? error.message : "unknown failure";
  // WebSocket control frames allow at most 123 UTF-8 bytes. Keep diagnostics
  // useful and transport-safe without placing page/application text in logs.
  const ascii = detail
    .replace(/[^\x20-\x7e]/g, "?")
    .replace(/\s+/g, " ")
    .trim();
  return `frame stream unavailable: ${ascii || "unknown failure"}`.slice(0, 120);
}

class ProtocolError extends Error {
  constructor(
    readonly code: InteractionError["code"],
    message: string,
    readonly status: number,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "ProtocolError";
  }
}

/** The pause before a read route tries an unclassified failure once more. */
export const BROWSER_READ_RETRY_PAUSE_MS = 250;

/** A failure protocolResponse can only report as a generic driver failure:
 * nothing classified it, so it says nothing about whether it will recur. */
function unclassifiedFailure(error: unknown): boolean {
  return !(
    error instanceof BrowserWorkingRuntimeUnavailableError ||
    error instanceof WorkingCopyAdoptionError ||
    error instanceof ProtocolError ||
    error instanceof InteractionControllerError ||
    error instanceof InteractionDefiniteDriverError ||
    error instanceof InteractionOutcomeUnknownDriverError ||
    error instanceof CdpResponseRefusedError
  );
}

// Only explicitly read-only browser routes may translate an uncertain CDP
// transport result into a retryable read, or repeat a read. Never apply this
// to target creation, selection, closure, or journaled action dispatch; those
// may already have run.
//
// A read that failed for a reason nothing classified (a page whose frames were
// still changing, as while it loads) usually succeeds a moment later, so it is
// tried once more after a short pause. If that fails too, the caller gets a
// retryable error rather than a final driver failure. Each such failure is
// reported, so its cause reaches the controller's log.
async function browserReadResponse<T>(
  operation: "target inventory" | "observation" | "screenshot",
  read: () => Promise<T>,
  reportFailure: (error: unknown) => void,
  respond: (value: T) => Response = (value) => success(value),
): Promise<Response> {
  for (let attempt = 1; ; attempt += 1) {
    let value: T;
    try {
      value = await read();
    } catch (error) {
      if (
        error instanceof CdpTransportError ||
        error instanceof CdpSessionDetachedError ||
        (error instanceof CdpProtocolError && error.code === -32_000)
      ) {
        const timeout = error instanceof CdpCommandTimeoutError;
        return failure(
          timeout ? "timeout" : "resource_unavailable",
          `browser ${operation} ${timeout ? "timed out" : "unavailable"}`,
          true,
          timeout ? 504 : 503,
        );
      }
      if (!unclassifiedFailure(error)) throw error;
      reportFailure(error);
      if (attempt === 1) {
        await new Promise((resolve) => setTimeout(resolve, BROWSER_READ_RETRY_PAUSE_MS));
        continue;
      }
      // The driver's error class and frame travel beside the error, as for a
      // driver failure, so the caller's log keeps the cause.
      return failureResponse(
        "resource_unavailable",
        `browser ${operation} unavailable`,
        true,
        503,
        undefined,
        { diagnostic: interactionDriverDiagnostic(error) },
      );
    }
    return respond(value);
  }
}

/** The protocol failure for a thrown value. A driver failure also carries an
 * operator diagnostic beside the error (never inside it, so callers and models
 * see the same error) and is reported to `onDriverFailure` for local logs. A
 * typed driver error's operator-only failure reason travels beside the error
 * the same way. */
function protocolResponse(
  error: unknown,
  onDriverFailure?: (diagnostic: InteractionDriverDiagnostic) => void,
): Response {
  const fail = (
    code: InteractionError["code"],
    message: string,
    retryable: boolean,
    status: number,
    details?: Record<string, string>,
    failureReason?: InteractionFailureReason,
  ): Response => {
    if (code !== "driver_failed")
      return failureResponse(code, message, retryable, status, details, { failureReason });
    const diagnostic = interactionDriverDiagnostic(error);
    try {
      onDriverFailure?.(diagnostic);
    } catch {
      // Diagnostics must never alter the controller response contract.
    }
    return failureResponse(code, message, retryable, status, details, {
      diagnostic,
      failureReason,
    });
  };
  if (error instanceof BrowserWorkingRuntimeUnavailableError) {
    return fail(
      "resource_unavailable",
      error.message,
      false,
      409,
      error.reason ? { reason: error.reason } : undefined,
    );
  }
  if (error instanceof WorkingCopyAdoptionError) {
    return fail(
      error.reason === "unsupported_platform"
        ? "unsupported"
        : error.reason === "operation_conflict"
          ? "operation_conflict"
          : "resource_unavailable",
      error.message,
      false,
      error.reason === "unsupported_platform" ? 422 : 409,
      { reason: error.reason },
    );
  }
  if (error instanceof ProtocolError)
    return fail(error.code, error.message, error.retryable, error.status);
  if (error instanceof InteractionControllerError) {
    return fail(
      error.code === "journal_full" ? "resource_unavailable" : error.code,
      error.message,
      error.retryable,
      interactionStatus(error.code),
    );
  }
  if (error instanceof InteractionDefiniteDriverError) {
    return fail(
      error.code,
      error.message,
      false,
      interactionStatus(error.code),
      undefined,
      error.failureReason,
    );
  }
  // A driver that cannot tell whether its change happened (a tab close whose
  // browser connection ended) says so, so the caller checks before retrying.
  if (error instanceof InteractionOutcomeUnknownDriverError) {
    return fail(
      error.code,
      error.message,
      error.retryable,
      interactionStatus(error.code),
      undefined,
      error.failureReason,
    );
  }
  // One reply the browser connection refused (too large, or not JSON) failed
  // only this request; the same request would fail again, a smaller one not.
  if (error instanceof CdpResponseRefusedError) {
    return fail(
      "invalid_action",
      error.method === "Page.captureScreenshot"
        ? "the page's screenshot is too large to transfer; capture the viewport instead of the full page, or use JPEG"
        : "the page's reply is too large to transfer; read a smaller part of the page",
      false,
      interactionStatus("invalid_action"),
    );
  }
  return fail("driver_failed", "interaction controller request failed", false, 500);
}

function success(data: unknown, status = 200): Response {
  const body = JSON.stringify({
    protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
    ok: true,
    data,
  });
  if (Buffer.byteLength(body) > BROWSER_CONTROL_MAX_JSON_BYTES) {
    throw new ProtocolError(
      "resource_unavailable",
      "browser controller response exceeds its wire envelope",
      503,
    );
  }
  return new Response(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
    },
  });
}

function failure(
  code: InteractionError["code"],
  message: string,
  retryable: boolean,
  status: number,
  details?: Record<string, string>,
): Response {
  return failureResponse(code, message, retryable, status, details);
}

function failureResponse(
  code: InteractionError["code"],
  message: string,
  retryable: boolean,
  status: number,
  details?: Record<string, string>,
  beside: {
    diagnostic?: InteractionDriverDiagnostic | undefined;
    failureReason?: InteractionFailureReason | undefined;
  } = {},
): Response {
  const headers: Record<string, string> = { "cache-control": "no-store" };
  if (status === 401) headers["www-authenticate"] = "Bearer";
  headers["content-type"] = "application/json; charset=utf-8";
  return new Response(
    JSON.stringify({
      protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
      ok: false,
      error: { code, message, retryable, ...(details ? { details } : {}) },
      ...(beside.diagnostic ? { diagnostic: beside.diagnostic } : {}),
      // Clients that predate the field ignore it.
      ...(beside.failureReason ? { failureReason: beside.failureReason } : {}),
    }),
    { status, headers },
  );
}

function interactionStatus(code: string): number {
  if (code === "resource_not_found" || code === "target_not_found") return 404;
  if (code === "permission_denied") return 403;
  if (code === "machine_locked") return 423;
  if (code === "capacity_exhausted") return 409;
  if (code === "tab_not_responding" || code === "tab_crashed") return 409;
  if (code.endsWith("_stale") || code === "operation_conflict" || code === "outcome_unknown")
    return 409;
  if (code === "resource_unavailable" || code === "controller_lost" || code === "journal_full")
    return 503;
  if (code === "timeout") return 504;
  if (code === "invalid_action" || code === "locator_not_found" || code === "locator_ambiguous")
    return 400;
  if (code === "unsupported") return 422;
  return 500;
}

function routeNeedsControl(segments: readonly string[], request: Request): boolean {
  // Passkey sync carries private keys both ways.
  if (segments[3] === "passkeys") return true;
  if (
    segments[3] === "actions" ||
    segments[3] === "external-auth" ||
    (segments[3] === "downloads" && (segments[5] === "exports" || segments[5] === "uploads")) ||
    (segments[3] === "recordings" && request.method === "POST") ||
    (segments[3] === "operations" && request.method === "POST")
  ) {
    return true;
  }
  if (segments[3] !== "targets") return false;
  if (segments.length === 4) return request.method === "POST";
  if (segments.length === 5)
    return (
      request.method === "DELETE" ||
      (segments[4] === "open-with-inventory" && request.method === "POST")
    );
  return segments[5] === "select";
}

function routeNeedsComputerControl(segments: readonly string[]): boolean {
  return segments[3] === "actions" || segments[3] === "native-calls" || segments[3] === "heartbeat";
}

async function readJson(request: Request): Promise<unknown> {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    throw new ProtocolError("invalid_action", "application/json body is required", 415);
  }
  const declared = request.headers.get("content-length");
  if (declared) {
    if (!/^(0|[1-9][0-9]*)$/u.test(declared) || !Number.isSafeInteger(Number(declared))) {
      throw new ProtocolError("invalid_action", "content-length is invalid", 400);
    }
    if (Number(declared) > BROWSER_CONTROL_MAX_JSON_BYTES) {
      throw new ProtocolError("invalid_action", "request body is too large", 413);
    }
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > BROWSER_CONTROL_MAX_JSON_BYTES) {
    throw new ProtocolError("invalid_action", "request body is empty or too large", 413);
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new ProtocolError("invalid_action", "request body is invalid JSON", 400);
  }
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const value = await readJson(request);
  if (!isRecord(value)) throw new ProtocolError("invalid_action", "JSON object is required", 400);
  return value;
}

function parseActionCommand(value: unknown): BrowserActionCommandValue {
  const result = BrowserActionCommand.safeParse(value);
  if (!result.success) throw new ProtocolError("invalid_action", "browser action is invalid", 400);
  return result.data;
}

function parseExternalAuthCommand(value: unknown): BrowserExternalAuthCommandValue {
  const result = BrowserExternalAuthCommand.safeParse(value);
  if (!result.success) {
    throw new ProtocolError("invalid_action", "external-auth command is invalid", 400);
  }
  return result.data;
}

function parseComputerActionCommand(value: unknown): ComputerActionCommandValue {
  const result = ComputerActionCommand.safeParse(value);
  if (!result.success) throw new ProtocolError("invalid_action", "computer action is invalid", 400);
  return result.data;
}

function parseCreateSession(value: Record<string, unknown>): {
  browserSessionId: string;
  controllerGeneration: string;
  tokenGeneration: number;
  controlToken: string;
  viewToken: string;
  headed: boolean;
  initialUrl?: string;
  recoverExistingWorkingDirectory?: true;
  transport?: NonNullable<BrowserSupervisorSessionOptions["transport"]>;
  networkRoute?: NonNullable<BrowserSupervisorSessionOptions["networkRoute"]>;
  linkedComputer?: { computerSessionId: string; controllerGeneration: string };
  restore?: BrowserStateRestoreInput & { dataKey: Buffer; aad: Buffer };
} {
  assertOnlyKeys(value, [
    "browserSessionId",
    "controllerGeneration",
    "tokenGeneration",
    "controlToken",
    "viewToken",
    "headed",
    "initialUrl",
    "transport",
    "networkRoute",
    "linkedComputer",
    "restore",
    "recoverExistingWorkingDirectory",
  ]);
  if (
    value.recoverExistingWorkingDirectory !== undefined &&
    (value.recoverExistingWorkingDirectory !== true ||
      value.restore !== undefined ||
      value.initialUrl !== undefined)
  ) {
    throw new ProtocolError(
      "invalid_action",
      "working directory recovery cannot restore or navigate",
      400,
    );
  }
  return {
    browserSessionId: requireUuid(value.browserSessionId, "browserSessionId"),
    controllerGeneration: requireGeneration(value.controllerGeneration),
    tokenGeneration: requireInteger(
      value.tokenGeneration,
      "tokenGeneration",
      1,
      MAX_TOKEN_GENERATION,
    ),
    controlToken: requireToken(value.controlToken, "controlToken"),
    viewToken: requireToken(value.viewToken, "viewToken"),
    headed: requireBoolean(value.headed, "headed"),
    ...(value.recoverExistingWorkingDirectory
      ? { recoverExistingWorkingDirectory: true as const }
      : {}),
    ...(value.initialUrl === undefined
      ? {}
      : { initialUrl: requireString(value.initialUrl, "initialUrl", 16_384) }),
    ...(value.transport === undefined ? {} : { transport: parseBrowserTransport(value.transport) }),
    ...(value.networkRoute === undefined
      ? {}
      : { networkRoute: parseBrowserNetworkRoute(value.networkRoute) }),
    ...(value.linkedComputer === undefined
      ? {}
      : { linkedComputer: parseLinkedComputer(value.linkedComputer) }),
    ...(value.restore === undefined ? {} : { restore: parseStateRestore(value.restore) }),
  };
}

function parseBrowserNetworkRoute(
  value: unknown,
): NonNullable<BrowserSupervisorSessionOptions["networkRoute"]> {
  if (!isRecord(value)) {
    throw new ProtocolError("invalid_action", "browser network route is invalid", 400);
  }
  assertOnlyKeys(value, [
    "routeId",
    "routeVersion",
    "authorityDigest",
    "kind",
    "consistency",
    "proxyUrl",
    "providerRoute",
  ]);
  if (
    value.kind !== "direct" &&
    value.kind !== "proxy" &&
    value.kind !== "managed" &&
    value.kind !== "tunnel"
  ) {
    throw new ProtocolError("invalid_action", "browser network route kind is unsupported", 400);
  }
  const consistency = NetworkRouteConsistency.safeParse(value.consistency);
  if (!consistency.success) {
    throw new ProtocolError("invalid_action", "browser network route consistency is invalid", 400);
  }
  const authorityDigest = requireString(
    value.authorityDigest,
    "browser network route authority digest",
    256,
  );
  if (!/^[A-Za-z0-9._~-]{16,256}$/u.test(authorityDigest)) {
    throw new ProtocolError("invalid_action", "browser network route authority is invalid", 400);
  }
  return {
    routeId: requireUuid(value.routeId, "browser network route id"),
    routeVersion: requireInteger(
      value.routeVersion,
      "browser network route version",
      1,
      MAX_TOKEN_GENERATION,
    ),
    authorityDigest,
    kind: value.kind,
    consistency: consistency.data,
    ...(value.proxyUrl === undefined
      ? {}
      : {
          proxyUrl: requireString(value.proxyUrl, "browser proxy authority", 16_384),
        }),
    ...(value.providerRoute === undefined
      ? {}
      : { providerRoute: parseManagedProviderRoute(value.providerRoute) }),
  };
}

function parseManagedProviderRoute(
  value: unknown,
): NonNullable<NonNullable<BrowserSupervisorSessionOptions["networkRoute"]>["providerRoute"]> {
  if (!isRecord(value)) {
    throw new ProtocolError("invalid_action", "managed browser route is invalid", 400);
  }
  assertOnlyKeys(value, ["providerId", "routeId", "egressClass", "region"]);
  if (value.providerId !== "browserbase" && value.providerId !== "kernel") {
    throw new ProtocolError("invalid_action", "managed browser route provider is unsupported", 400);
  }
  if (
    value.egressClass !== "datacenter" &&
    value.egressClass !== "residential" &&
    value.egressClass !== "isp"
  ) {
    throw new ProtocolError("invalid_action", "managed browser route egress is invalid", 400);
  }
  if (value.region !== null && typeof value.region !== "string") {
    throw new ProtocolError("invalid_action", "managed browser route region is invalid", 400);
  }
  return {
    providerId: value.providerId,
    routeId: requireOpaqueId(value.routeId, "managed browser provider route id"),
    egressClass: value.egressClass,
    region:
      value.region === null ? null : requireOpaqueId(value.region, "managed browser route region"),
  };
}

function parseLinkedComputer(value: unknown): {
  computerSessionId: string;
  controllerGeneration: string;
} {
  if (!isRecord(value)) {
    throw new ProtocolError("invalid_action", "linkedComputer is invalid", 400);
  }
  assertOnlyKeys(value, ["computerSessionId", "controllerGeneration"]);
  return {
    computerSessionId: requireUuid(value.computerSessionId, "linkedComputer.computerSessionId"),
    controllerGeneration: requireGeneration(value.controllerGeneration),
  };
}

function parseCreateComputerSession(value: Record<string, unknown>): {
  cursorIdentity?: import("@opengeni/contracts").ComputerCursorIdentity;
  computerSessionId: string;
  controllerGeneration: string;
  tokenGeneration: number;
  controlToken: string;
  viewToken: string;
} {
  assertOnlyKeys(value, [
    "computerSessionId",
    "controllerGeneration",
    "tokenGeneration",
    "controlToken",
    "viewToken",
    "cursorIdentity",
  ]);
  return {
    computerSessionId: requireUuid(value.computerSessionId, "computerSessionId"),
    ...(value.cursorIdentity === undefined
      ? {}
      : { cursorIdentity: parseCursorIdentity(value.cursorIdentity) }),
    controllerGeneration: requireGeneration(value.controllerGeneration),
    tokenGeneration: requireInteger(
      value.tokenGeneration,
      "tokenGeneration",
      1,
      MAX_TOKEN_GENERATION,
    ),
    controlToken: requireToken(value.controlToken, "controlToken"),
    viewToken: requireToken(value.viewToken, "viewToken"),
  };
}

function parseCursorIdentity(value: unknown): import("@opengeni/contracts").ComputerCursorIdentity {
  const parsed = ComputerCursorIdentity.safeParse(value);
  if (!parsed.success) throw new ProtocolError("invalid_action", "cursor identity is invalid", 400);
  return parsed.data;
}

function parseBrowserTransport(
  value: unknown,
): NonNullable<BrowserSupervisorSessionOptions["transport"]> {
  if (!isRecord(value)) {
    throw new ProtocolError("invalid_action", "browser transport is invalid", 400);
  }
  if (value.kind === "managed") {
    assertOnlyKeys(value, ["kind", "engine", "ephemeralPartition"]);
    if (
      value.engine !== undefined &&
      value.engine !== "chromium" &&
      value.engine !== "lightpanda"
    ) {
      throw new ProtocolError("invalid_action", "managed browser engine is unsupported", 400);
    }
    if (
      value.ephemeralPartition !== undefined &&
      (typeof value.ephemeralPartition !== "string" ||
        !/^[0-9a-f]{64}$/u.test(value.ephemeralPartition))
    ) {
      throw new ProtocolError("invalid_action", "ephemeral browser partition is invalid", 400);
    }
    return {
      kind: "managed",
      engine: value.engine ?? "chromium",
      ...(value.ephemeralPartition ? { ephemeralPartition: value.ephemeralPartition } : {}),
    };
  }
  if (value.kind === "external_provider") {
    assertOnlyKeys(value, [
      "kind",
      "providerId",
      "placementId",
      "authority",
      "timeoutSeconds",
      "stealth",
    ]);
    if (value.providerId !== "browserbase" && value.providerId !== "kernel") {
      throw new ProtocolError("invalid_action", "external browser provider is unsupported", 400);
    }
    if (!isRecord(value.authority)) {
      throw new ProtocolError("invalid_action", "external browser authority is invalid", 400);
    }
    assertOnlyKeys(value.authority, ["apiKey", "endpoint"]);
    return {
      kind: "external_provider",
      providerId: value.providerId,
      placementId: requireOpaqueId(value.placementId, "external browser placement id"),
      authority: {
        apiKey: requireString(
          value.authority.apiKey,
          "external browser provider credential",
          8_192,
        ),
        ...(value.authority.endpoint === undefined
          ? {}
          : {
              endpoint: requireHttpEndpoint(
                value.authority.endpoint,
                "external browser provider endpoint",
              ),
            }),
      },
      ...(value.timeoutSeconds === undefined
        ? {}
        : {
            timeoutSeconds: requireInteger(
              value.timeoutSeconds,
              "external browser timeout",
              1,
              86_400,
            ),
          }),
      ...(value.stealth === undefined
        ? {}
        : { stealth: requireBoolean(value.stealth, "external browser stealth") }),
    };
  }
  if (value.kind !== "attached_chrome") {
    throw new ProtocolError("invalid_action", "browser transport is unsupported", 400);
  }
  assertOnlyKeys(value, [
    "kind",
    "deviceId",
    "connectionGeneration",
    "browserName",
    "browserVersion",
  ]);
  return {
    kind: "attached_chrome",
    deviceId: requireUuid(value.deviceId, "attached browser id"),
    connectionGeneration: requireString(
      value.connectionGeneration,
      "attached browser connection generation",
      512,
    ),
    browserName: requireString(value.browserName, "attached browser name", 100),
    browserVersion: requireString(value.browserVersion, "attached browser version", 256),
  };
}

function requireHttpEndpoint(value: unknown, label: string): string {
  const text = requireString(value, label, 16_384);
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new ProtocolError("invalid_action", `${label} is invalid`, 400);
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    throw new ProtocolError("invalid_action", `${label} is invalid`, 400);
  }
  return parsed.toString().replace(/\/$/u, "");
}

function parseStateRestore(
  value: unknown,
): BrowserStateRestoreInput & { dataKey: Buffer; aad: Buffer } {
  if (!isRecord(value)) {
    throw new ProtocolError("invalid_action", "browser state restore is invalid", 400);
  }
  assertOnlyKeys(value, [
    "objectKey",
    "format",
    "artifactDigest",
    "contentDigest",
    "manifestDigest",
    "sizeBytes",
    "dataKeyBase64",
    "aadBase64",
    "materialization",
    "download",
  ]);
  if (!isRecord(value.download)) {
    throw new ProtocolError("invalid_action", "browser state restore download is invalid", 400);
  }
  assertOnlyKeys(value.download, ["url", "expiresAt"]);
  const materialization = BrowserRevisionMaterialization.safeParse(value.materialization);
  if (!materialization.success) {
    throw new ProtocolError(
      "invalid_action",
      "browser state restore materialization is invalid",
      400,
    );
  }
  if (value.format !== BROWSER_PROFILE_ARTIFACT_FORMAT) {
    throw new ProtocolError("invalid_action", "browser state restore format is unsupported", 400);
  }
  const dataKey = requireCanonicalBase64(value.dataKeyBase64, 32, 32, "browser state data key");
  let aad: Buffer | null = null;
  try {
    aad = requireCanonicalBase64(value.aadBase64, 1, 16 * 1024, "browser state associated data");
    return {
      objectKey: requireBrowserStateObjectKey(value.objectKey),
      format: BROWSER_PROFILE_ARTIFACT_FORMAT,
      artifactDigest: requireSha256(value.artifactDigest, "artifact digest"),
      contentDigest: requireSha256(value.contentDigest, "content digest"),
      manifestDigest: requireSha256(value.manifestDigest, "manifest digest"),
      sizeBytes: requireInteger(
        value.sizeBytes,
        "browser state artifact size",
        1,
        Number.MAX_SAFE_INTEGER,
      ),
      dataKey,
      aad,
      materialization: materialization.data,
      download: {
        url: requireString(value.download.url, "browser state download URL", 16 * 1024),
        expiresAt: requireString(value.download.expiresAt, "browser state download expiry", 128),
      },
    };
  } catch (error) {
    dataKey.fill(0);
    aad?.fill(0);
    throw error;
  }
}

function parseStateCapture(
  value: Record<string, unknown>,
  browserSessionId: string,
): BrowserStateCaptureInput & { dataKey: Buffer; aad: Buffer } {
  assertOnlyKeys(value, [
    "operationId",
    "controllerGeneration",
    "objectKey",
    "afterCapture",
    "dataKeyBase64",
    "aadBase64",
    "upload",
  ]);
  if (!isRecord(value.upload)) {
    throw new ProtocolError("invalid_action", "browser state upload is invalid", 400);
  }
  assertOnlyKeys(value.upload, ["url", "requiredHeaders", "expiresAt"]);
  if (!isRecord(value.upload.requiredHeaders)) {
    throw new ProtocolError("invalid_action", "browser state upload headers are invalid", 400);
  }
  const requiredHeaders: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(value.upload.requiredHeaders)) {
    requiredHeaders[name] = requireString(headerValue, "browser state upload header", 8_192);
  }
  const dataKey = requireCanonicalBase64(value.dataKeyBase64, 32, 32, "browser state data key");
  let aad: Buffer | null = null;
  try {
    aad = requireCanonicalBase64(value.aadBase64, 1, 16 * 1024, "browser state associated data");
    return {
      browserSessionId,
      operationId: requireUuid(value.operationId, "browser state operation id"),
      controllerGeneration: requireGeneration(value.controllerGeneration),
      objectKey: requireBrowserStateObjectKey(value.objectKey),
      afterCapture: requireStateCaptureDisposition(value.afterCapture),
      dataKey,
      aad,
      upload: {
        url: requireString(value.upload.url, "browser state upload URL", 16 * 1024),
        requiredHeaders,
        expiresAt: requireString(value.upload.expiresAt, "browser state upload expiry", 128),
      },
    };
  } catch (error) {
    dataKey.fill(0);
    aad?.fill(0);
    throw error;
  }
}

function requireStateCaptureDisposition(value: unknown): "restart" | "stop" {
  if (value !== "restart" && value !== "stop") {
    throw new ProtocolError(
      "invalid_action",
      "browser state post-capture behavior is invalid",
      400,
    );
  }
  return value;
}

function requireBrowserStateObjectKey(value: unknown): string {
  const key = requireString(value, "browser state object key", 2_048);
  if (
    !/^workspaces\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/browser-state\/[A-Za-z0-9._=-]+(?:\/[A-Za-z0-9._=-]+)*$/iu.test(
      key,
    )
  ) {
    throw new ProtocolError("invalid_action", "browser state object key is invalid", 400);
  }
  return key;
}

function requireSha256(value: unknown, label: string): string {
  const digest = requireString(value, label, 64);
  if (!/^[0-9a-f]{64}$/u.test(digest)) {
    throw new ProtocolError("invalid_action", `${label} is invalid`, 400);
  }
  return digest;
}

function requireCanonicalBase64(
  value: unknown,
  minimumBytes: number,
  maximumBytes: number,
  label: string,
): Buffer {
  const encoded = requireString(value, label, Math.ceil((maximumBytes * 4) / 3) + 4);
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(encoded)) {
    throw new ProtocolError("invalid_action", `${label} is invalid`, 400);
  }
  const decoded = Buffer.from(encoded, "base64");
  if (
    decoded.byteLength < minimumBytes ||
    decoded.byteLength > maximumBytes ||
    decoded.toString("base64") !== encoded
  ) {
    decoded.fill(0);
    throw new ProtocolError("invalid_action", `${label} is invalid`, 400);
  }
  return decoded;
}

function bearerToken(request: Request): string | null {
  const value = request.headers.get("authorization");
  if (!value?.startsWith("Bearer ")) return null;
  try {
    return requireToken(value.slice(7), "bearer token");
  } catch {
    return null;
  }
}

function requireToken(value: unknown, label: string): string {
  if (typeof value !== "string" || !TOKEN_PATTERN.test(value)) {
    throw new ProtocolError("permission_denied", `${label} is invalid`, 401);
  }
  return value;
}

function tokenDigest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function sameDigest(left: Buffer, right: Buffer): boolean {
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

function binding(authority: SessionAuthority | BrowserSessionReference): BrowserSessionReference {
  return {
    browserSessionId: authority.browserSessionId,
    controllerGeneration: authority.controllerGeneration,
  };
}

function computerBinding(
  authority: ComputerSessionAuthority | ComputerSessionReference,
): ComputerSessionReference {
  return {
    computerSessionId: authority.computerSessionId,
    controllerGeneration: authority.controllerGeneration,
  };
}

function pathSegments(pathname: string): string[] {
  try {
    return pathname
      .split("/")
      .filter(Boolean)
      .map((segment) => decodeURIComponent(segment));
  } catch {
    throw new ProtocolError("invalid_action", "path encoding is invalid", 400);
  }
}

function requireUuid(value: unknown, label: string): string {
  const string = requireString(value, label, 36);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(string)) {
    throw new ProtocolError("invalid_action", `${label} must be a UUID`, 400);
  }
  return string;
}

function requireGeneration(value: unknown): string {
  const generation = requireString(value, "controllerGeneration", 256);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(generation)) {
    throw new ProtocolError("invalid_action", "controllerGeneration is invalid", 400);
  }
  return generation;
}

function requireOpaqueId(value: unknown, label: string): string {
  const id = requireString(value, label, 512);
  if (/[\x00-\x1f\x7f]/u.test(id)) {
    throw new ProtocolError("invalid_action", `${label} is invalid`, 400);
  }
  return id;
}

function requireString(value: unknown, label: string, maxBytes: number): string {
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value) > maxBytes) {
    throw new ProtocolError("invalid_action", `${label} is invalid`, 400);
  }
  return value;
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") {
    throw new ProtocolError("invalid_action", `${label} must be boolean`, 400);
  }
  return value;
}

function requireInteger(value: unknown, label: string, minimum: number, maximum: number): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new ProtocolError("invalid_action", `${label} is invalid`, 400);
  }
  return value;
}

function parseInteger(
  value: string | null,
  label: string,
  minimum: number,
  maximum: number,
): number {
  if (value === null || !/^(0|[1-9][0-9]*)$/u.test(value)) {
    throw new ProtocolError("invalid_action", `${label} is invalid`, 400);
  }
  return requireInteger(Number(value), label, minimum, maximum);
}

function parseBoolean(value: string | null, label: string): boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new ProtocolError("invalid_action", `${label} is invalid`, 400);
}

function parseImageFormat(value: string | null): "jpeg" | "png" {
  if (value === "jpeg" || value === "png") return value;
  throw new ProtocolError("invalid_action", "image format is invalid", 400);
}

function parseDiagnosticKinds(value: string): BrowserDiagnosticKind[] {
  const kinds = value.split(",").filter(Boolean);
  const allowed = new Set<string>(BrowserDiagnosticKind.options);
  if (
    kinds.length === 0 ||
    kinds.length > allowed.size ||
    kinds.some((kind) => !allowed.has(kind))
  ) {
    throw new ProtocolError("invalid_action", "diagnostic kinds are invalid", 400);
  }
  return [...new Set(kinds)] as BrowserDiagnosticKind[];
}

function assertOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  if (Object.keys(value).some((key) => !allowedSet.has(key))) {
    throw new ProtocolError("invalid_action", "request contains unknown fields", 400);
  }
}

function normalizeOrigin(value: string): string {
  const url = new URL(value);
  if (url.origin === "null" || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("allowed browser origin must be an absolute origin");
  }
  return url.origin;
}

function parseOrigin(value: unknown): string {
  if (typeof value !== "string") {
    throw new ProtocolError("invalid_action", "origin is invalid", 400);
  }
  try {
    return normalizeOrigin(value);
  } catch {
    throw new ProtocolError("invalid_action", "origin must be an absolute origin", 400);
  }
}

function requireFutureTimestamp(
  value: unknown,
  label: string,
): { value: string; milliseconds: number } {
  if (
    typeof value !== "string" ||
    value.length > 128 ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)
  ) {
    throw new ProtocolError("invalid_action", `${label} is invalid`, 400);
  }
  const milliseconds = Date.parse(value);
  const remaining = milliseconds - Date.now();
  if (!Number.isFinite(milliseconds) || remaining <= 0 || remaining > MAX_VIEW_GRANT_TTL_MS) {
    throw new ProtocolError("invalid_action", `${label} is outside its supported window`, 400);
  }
  return { value, milliseconds };
}

function safeNormalizeOrigin(value: string): string | null {
  try {
    return normalizeOrigin(value);
  } catch {
    return null;
  }
}

function formatHost(hostname: string): string {
  return hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
}

function sameRfbScope(left: ComputerRfbScope, right: ComputerRfbScope): boolean {
  return (
    left.targetId === right.targetId &&
    left.targetGeneration === right.targetGeneration &&
    left.inputAllowed === right.inputAllowed
  );
}

/** Whether the caller asked for observation notices; only it receives and
 * uses one up (see BROWSER_OBSERVATION_NOTICES_PARAMETER). */
function observationNotices(url: URL): { notices?: true } {
  return url.searchParams.get(BROWSER_OBSERVATION_NOTICES_PARAMETER) === "1"
    ? { notices: true }
    : {};
}
