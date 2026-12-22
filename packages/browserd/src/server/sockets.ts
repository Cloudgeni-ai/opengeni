import { COMPUTER_RFB_WEBSOCKET_PROTOCOL } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import { connect } from "node:net";
import type { ComputerFrameStreamOptions } from "../computer-media";
import {
  COMPUTER_CONTROL_WEBSOCKET_PROTOCOL,
  encodeComputerFrameMessage,
} from "../computer-protocol";
import type { BrowserFrameStreamOptions } from "../media";
import {
  BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX,
  BROWSER_CONTROL_WEBSOCKET_PROTOCOL,
  encodeBrowserFrameMessage,
} from "../protocol";
import { RfbClientFilter } from "../rfb-client-filter";
import type { BrowserSessionReference } from "../supervisor/types";
import { requireToken } from "./access";
import {
  binding,
  computerBinding,
  parseImageFormat,
  parseInteger,
  requireOpaqueId,
} from "./parameters";
import { ProtocolError } from "./responses";
import { ControlServerState } from "./state";
import type { BrowserServer, BrowserSocket } from "./types";

const MAX_RFB_INPUT_BUFFER_BYTES = 1024 * 1024;

/** The payload of the ping a browser frame socket gets once its subscription
 * is open (the agent's relay pump waits for it). */
const BROWSER_FRAMES_SUBSCRIBED_PING = "opengeni.frames.subscribed";

/** Live frames and remote-screen connections. @internal */
export abstract class ControlServerSockets extends ControlServerState {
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
