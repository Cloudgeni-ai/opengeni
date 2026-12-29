import { BROWSER_CONTROL_PORT } from "@opengeni/contracts";
import type { ComputerSupervisor } from "../computer-supervisor";
import { BROWSER_CONTROL_MAX_JSON_BYTES } from "../protocol";
import type { BrowserSupervisor } from "../supervisor";
import type { UpdateBlocker } from "../update-admission";
import { bearerToken, formatHost, requireToken, sameDigest, tokenDigest } from "./access";
import { BROWSER_CONTROL_IDLE_TIMEOUT_SECONDS } from "./limits";
import { assertOnlyKeys, normalizeOrigin, parseOrigin } from "./parameters";
import { readJsonObject } from "./request-parsing";
import { ProtocolError, success } from "./responses";
import type {
  BrowserControlServerOptions,
  BrowserServer,
  BrowserSocket,
  ComputerSessionAuthority,
  ComputerSessionAuthorization,
  ControllerFailureContext,
  InteractionSocketData,
  SessionAuthority,
  SessionAuthorization,
  ViewGrant,
} from "./types";

const MAX_ALLOWED_ORIGINS = 64;

/** The sessions a control server serves, who may use them and the locks around their life cycle. @internal */
export abstract class ControlServerState {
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
