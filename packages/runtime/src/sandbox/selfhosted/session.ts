// `SelfhostedSession` + `SelfhostedSandboxClient` — the NATS-backed structural
// sandbox surface for the `selfhosted` backend (bring-your-own-compute).
//
// The insight: every existing seam (Channel-A exec/fs/git, the
// viewer's `resolveExposedPort`) consumes a provider session
// STRUCTURALLY — `session.exec ?? session.execCommand`, `session.readFile`,
// `session.resolveExposedPort`, `session.serializeSessionState`. If the
// selfhosted client's `create()`/`resume()` return a session presenting that
// EXACT surface — but backed by `ControlRpc` (request/reply to the agent over
// the exact claimed process subject, encoded via `@opengeni/agent-proto`) instead of a
// provider SDK — then those seams work UNCHANGED. The agent IS the box.
//
// The session depends ONLY on `ControlRpc` + `{workspaceId, agentId}` (+ the
// relay config for the stream-URL SHAPE). It knows nothing about NATS directly
// (the M3/M4 seam). `serializeSessionState`/`deserializeSessionState` round-trip
// `{agentId}` ONLY — resume = re-address the live subject, NO provider state.
import {
  type BrowserControlEnsureRequest,
  type BrowserControlEnsureResponse,
  type BrowserFramesOpenRequest,
  type ComputerFramesOpenRequest,
  type ControlRequest,
  type ControlResponse,
  ErrorCode,
  type StreamChannel,
} from "@opengeni/agent-proto";
import { DESKTOP_STREAM_PORT } from "@opengeni/contracts";
import {
  BROWSER_CONTROL_HTTP_REPLY_GRACE_MS,
  type BrowserControlHttpCall,
  type BrowserControlHttpOutcome,
} from "../browser-control-http";
import type { ExposedPortEndpoint } from "../stream-port";
import { SelfhostedControlError } from "./control-rpc";
import { SelfhostedCommands } from "./session/commands";
import { kindToProtocol, randomNonce } from "./session/exec-rules";
import { channelKey } from "./session/paths";
import { SELFHOSTED_RELAY_STREAM_PATH, type SelfhostedSessionState } from "./session/types";

export { type SelfhostedApplyDiff, setSelfhostedApplyDiff } from "./session/apply-diff";
export * from "./session/client";
export {
  type SelfhostedImageOutput,
  SELFHOSTED_DEFAULT_TIMEOUT_MS,
  SELFHOSTED_BACKGROUND_MAX_YIELD_MS,
} from "./session/constants";
export {
  type SelfhostedEditor,
  type SelfhostedRelayConfig,
  SELFHOSTED_RELAY_STREAM_PATH,
  type SelfhostedOpStreamDeps,
  type SelfhostedOperationResourcePolicy,
  type SelfhostedBackgroundCommandAdoption,
  type SelfhostedOperationAdmission,
  type SelfhostedSessionDeps,
  SelfhostedWorkspaceRootChangedError,
  type SelfhostedExecResult,
  type SelfhostedExecArgs,
  type SelfhostedSessionState,
} from "./session/types";

/**
 * A live selfhosted session — the structural `SandboxSessionLike` surface over a
 * `ControlRpc`. Mirrors Modal's session shape so Channel-A and viewer surfaces
 * consume it unchanged.
 */
export class SelfhostedSession extends SelfhostedCommands {
  /** SDK shell capability never calls this (gated on `supportsPty()` which is
   *  false), but the surface advertises it. Selfhosted exec has no interactive PTY
   *  session over the structured RPC, so a stdin write is unsupported. */
  supportsPty(): boolean {
    return false;
  }

  /** Ensure the loopback browser controller sidecar owned by this connected
   * machine. The authority scope is supplied by the caller and remains local. */
  async ensureBrowserControl(
    request: BrowserControlEnsureRequest,
  ): Promise<BrowserControlEnsureResponse> {
    const result = await this.call({
      $case: "browserControlEnsure",
      browserControlEnsure: request,
    });
    if (result.$case !== "browserControlEnsure") {
      throw new Error(`selfhosted ensureBrowserControl: unexpected result ${result.$case}`);
    }
    return result.browserControlEnsure;
  }

  /** Send one request to the agent-owned controller of an exact authority
   * scope, served inside the runner over loopback without starting a process.
   * `unsupported` means this connection's runner does not serve it and nothing
   * was sent. `controller_absent` means no controller for that scope and
   * generation accepted the request, so it was not delivered and the caller may
   * ensure the controller and send again. A body too large for one reply is
   * drained from the runner's spool; the request is never repeated. */
  async browserControlHttp(request: BrowserControlHttpCall): Promise<BrowserControlHttpOutcome> {
    const admission = await this.admitOperation(false, request.noWake);
    if (!admission.browserControlHttpSupported) return { kind: "unsupported" };
    // The runner bounds the request by timeoutMs; allow the reply to arrive.
    const rpcTimeoutMs = request.timeoutMs + BROWSER_CONTROL_HTTP_REPLY_GRACE_MS;
    let result: NonNullable<ControlResponse["result"]>;
    try {
      result = await this.call(
        {
          $case: "browserControlHttp",
          browserControlHttp: {
            scopeId: request.scopeId,
            scopeGeneration: request.scopeGeneration,
            method: request.method,
            path: request.path,
            bearerToken: request.bearerToken,
            body: request.body ?? new Uint8Array(),
            hasBody: request.body !== undefined,
            timeoutMs: request.timeoutMs,
            maxResponseBytes: String(request.maxResponseBytes),
          },
        },
        rpcTimeoutMs,
        admission,
      );
    } catch (error) {
      if (
        error instanceof SelfhostedControlError &&
        error.code === ErrorCode.ERROR_CODE_NOT_FOUND
      ) {
        return { kind: "controller_absent" };
      }
      throw error;
    }
    if (result.$case !== "browserControlHttp") {
      throw new Error(`selfhosted browserControlHttp: unexpected result ${result.$case}`);
    }
    const response = result.browserControlHttp;
    const totalBytes = Number(response.totalBytes);
    if (
      !Number.isSafeInteger(totalBytes) ||
      totalBytes < response.body.byteLength ||
      totalBytes > request.maxResponseBytes
    ) {
      throw new Error("selfhosted browserControlHttp: response length is invalid");
    }
    let body = response.body;
    if (response.spoolId) {
      const complete = new Uint8Array(totalBytes);
      complete.set(response.body, 0);
      let offset = response.body.byteLength;
      for (;;) {
        const read = await this.call(
          {
            $case: "browserControlHttpRead",
            browserControlHttpRead: { spoolId: response.spoolId, offset: String(offset) },
          },
          this.timeoutMs,
          admission,
        );
        if (read.$case !== "browserControlHttpRead") {
          throw new Error(`selfhosted browserControlHttpRead: unexpected result ${read.$case}`);
        }
        const part = read.browserControlHttpRead;
        if (offset + part.data.byteLength > totalBytes) {
          throw new Error("selfhosted browserControlHttpRead: response exceeds its length");
        }
        complete.set(part.data, offset);
        offset += part.data.byteLength;
        if (part.done) break;
        if (part.data.byteLength === 0) {
          throw new Error("selfhosted browserControlHttpRead: spool made no progress");
        }
      }
      if (offset !== totalBytes) {
        throw new Error("selfhosted browserControlHttpRead: response is incomplete");
      }
      body = complete;
    } else if (response.body.byteLength !== totalBytes) {
      throw new Error("selfhosted browserControlHttp: response is incomplete");
    }
    const headers = new Map<string, string>();
    for (const header of response.headers) headers.set(header.name.toLowerCase(), header.value);
    return { kind: "response", status: response.status, headers, body };
  }

  /** Open one browser-native frame producer and return its canonical relay
   * endpoint. This does not route through `resolveExposedPort`: that legacy
   * method allocates PTY/desktop resources based on fixed ports, while this op
   * returns the exact fresh browser StreamChannel allocated by the agent. */
  async openBrowserFrames(
    request: BrowserFramesOpenRequest,
  ): Promise<{ channel: StreamChannel; endpoint: ExposedPortEndpoint }> {
    const result = await this.call({
      $case: "browserFramesOpen",
      browserFramesOpen: request,
    });
    if (result.$case !== "browserFramesOpen" || !result.browserFramesOpen.channel) {
      throw new Error(`selfhosted openBrowserFrames: unexpected result ${result.$case}`);
    }
    const channel = result.browserFramesOpen.channel;
    return { channel, endpoint: this.relayEndpoint(channel) };
  }

  /** Open one ComputerSession frame producer through the same relay fabric. */
  async openComputerFrames(
    request: ComputerFramesOpenRequest,
  ): Promise<{ channel: StreamChannel; endpoint: ExposedPortEndpoint }> {
    const result = await this.call({
      $case: "computerFramesOpen",
      computerFramesOpen: request,
    });
    if (result.$case !== "computerFramesOpen" || !result.computerFramesOpen.channel) {
      throw new Error(`selfhosted openComputerFrames: unexpected result ${result.$case}`);
    }
    const channel = result.computerFramesOpen.channel;
    return { channel, endpoint: this.relayEndpoint(channel) };
  }

  /** A cheap liveness probe — request a Ping on the subject; returns true iff a
   *  responder answered (no AgentError). Used by `negotiateSelfhostedCapabilities`.
   *  The wire `nonce` is a uint64 (a numeric string), so the default is a random
   *  numeric value — NOT a UUID (which would fail proto uint64 encoding). */
  async ping(nonce = randomNonce()): Promise<boolean> {
    const admission = await this.admitOperation(false);
    const req: ControlRequest = {
      requestId: crypto.randomUUID(),
      epoch: this.epoch,
      resourcePolicy: undefined,
      op: { $case: "ping", ping: { nonce, controlReplayWindowMs: "0" } },
    };
    const res = await this.controlRpc.request(admission.subject, req, {
      timeoutMs: this.timeoutMs,
    });
    return !res.error && res.result?.$case === "ping";
  }

  /**
   * Resolve an exposed port to a relay stream endpoint (the viewer/pty plane).
   * Returns the relay URL SHAPE — `{host:relay, port, tls, query:channel-key}` —
   * after asking the agent to ensure a stream channel for the port. M8b wires the
   * real relay tier (the byte pump) behind THIS seam.
   *
   * THE CHANNEL-KEY QUERY (the M8b relay-dial contract): the relay
   * routes by `{workspaceId, agentId, port, channelId}` — the EXACT `ChannelKey::query` the
   * agent's relay client (`opengeni-agent-stream`) appends when it registers the
   * producer side: `ws=<workspaceId>&agent=<agentId>&port=<port>&channel=<channelId>`.
   * Channel id is routing identity, not a correlation hint, so concurrent PTYs
   * on one connected machine never replace one another. The viewer
   * dials `wss://<relay>/stream?ws=&agent=&port=&channel=` and presents the minted
   * `ogs_` token in-band (NEVER as a URL param) — the relay pairs it with the
   * producer by the routing key.
   */
  async resolveExposedPort(port: number): Promise<ExposedPortEndpoint> {
    // Ask the agent to ensure a relay PRODUCER channel exists for the port, using the
    // PORT-APPROPRIATE op. The PTY plane (7681) is INDEPENDENT of the desktop display:
    // route it through `ptyOpen` (which spawns/attaches a PTY and NEVER touches X11),
    // and ONLY the desktop framebuffer plane (6080) through `desktopEnsure` (which
    // hard-requires a live virtual display). Earlier M8b used `desktopEnsure` for
    // EVERY port — that wrongly coupled the terminal to the desktop probe, so a
    // headless (or display-degraded) machine could never get a terminal even though
    // `ptyOpen` would have succeeded. The returned channelId is the relay
    // routing identity; both ops carry a `StreamChannel` on their response.
    let channel: StreamChannel | undefined;
    if (port === DESKTOP_STREAM_PORT) {
      const result = await this.call({
        $case: "desktopEnsure",
        desktopEnsure: { width: 0, height: 0 },
      });
      if (result.$case !== "desktopEnsure") {
        throw new Error(
          `selfhosted resolveExposedPort(${port}): unexpected result ${result.$case}`,
        );
      }
      channel = result.desktopEnsure.channel;
    } else {
      // The PTY plane (7681) + any non-desktop stream port. `command: []` => the
      // user's default login shell; the agent's pty_pump bridges the PTY master to
      // the relay channel. Display-INDEPENDENT — works on a headless machine.
      const result = await this.call({
        $case: "ptyOpen",
        // Open the terminal in the exact host-native root bound to this session.
        ptyOpen: {
          command: [],
          cwd: this.workspaceRoot,
          env: {},
          cols: 0,
          rows: 0,
          term: "xterm-256color",
          scopeId: this.terminalScopeId,
          runAs: "",
        },
      });
      if (result.$case !== "ptyOpen") {
        throw new Error(
          `selfhosted resolveExposedPort(${port}): unexpected result ${result.$case}`,
        );
      }
      channel = result.ptyOpen.channel;
    }
    if (channel) return this.relayEndpoint(channel);
    const channelId = channelKey(this.controlWorkspaceId, this.agentId, port);
    const tls = this.relay.tls ?? true;
    // The routing key the relay pairs producer↔consumer by — IDENTICAL to the
    // agent's `ChannelKey::query`, including the stream-instance channel id.
    const routingQuery =
      `ws=${encodeURIComponent(this.controlWorkspaceId)}` +
      `&agent=${encodeURIComponent(this.agentId)}` +
      `&port=${port}` +
      `&channel=${encodeURIComponent(channelId)}`;
    return {
      host: this.relay.host,
      port: this.relay.port ?? (tls ? 443 : 80),
      tls,
      // The relay's wss route (`/stream`); buildStreamUrl honors `path`.
      path: this.relay.path ?? SELFHOSTED_RELAY_STREAM_PATH,
      query: routingQuery,
      relayChannel: { workspaceId: this.controlWorkspaceId, agentId: this.agentId, channelId },
    };
  }

  private relayEndpoint(channel: StreamChannel): ExposedPortEndpoint {
    // The viewer token is minted for this channel, so it must be this machine's
    // own: enrolled in the workspace it is addressed in, under its own id.
    if (channel.workspaceId !== this.controlWorkspaceId || channel.agentId !== this.agentId) {
      throw new Error("selfhosted stream channel does not belong to this machine");
    }
    const tls = this.relay.tls ?? true;
    const routingQuery =
      `ws=${encodeURIComponent(channel.workspaceId)}` +
      `&agent=${encodeURIComponent(channel.agentId)}` +
      `&port=${channel.port}` +
      `&channel=${encodeURIComponent(channel.channelId)}` +
      (channel.relayRoute ? `&route=${encodeURIComponent(channel.relayRoute)}` : "");
    return {
      host: this.relay.host,
      port: this.relay.port ?? (tls ? 443 : 80),
      tls,
      path: this.relay.path ?? SELFHOSTED_RELAY_STREAM_PATH,
      query: routingQuery,
      protocol: kindToProtocol(channel.kind),
      relayChannel: {
        workspaceId: channel.workspaceId,
        agentId: channel.agentId,
        channelId: channel.channelId,
      },
    };
  }

  /** Round-trip the persistable state — `{agentId}` ONLY (resume = re-address). */
  async serializeSessionState(): Promise<SelfhostedSessionState> {
    return { agentId: this.agentId };
  }
}
