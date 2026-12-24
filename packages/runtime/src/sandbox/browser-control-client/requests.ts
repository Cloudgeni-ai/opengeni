import {
  BROWSER_CONTROL_MAX_JSON_BYTES,
  BROWSER_CONTROL_PORT,
  COMPUTER_SCREENSHOT_MAX_BYTES,
  INTERACTION_REQUEST_TIMEOUT_MS,
} from "@opengeni/contracts";
import { randomUUID } from "node:crypto";
import type { BrowserControlHttpOutcome } from "../browser-control-http";
import { controllerStreamRequest, parseControllerStreamResponse } from "../browser-control-stream";
import { isAgentNotAnswered } from "../selfhosted/control-rpc";
import { exposedPortAllowsHostFetch } from "../stream-port";
import {
  CLIENT_ROOT,
  COMMAND_OK,
  nativeControllerPorts,
  placementControllerWorkdir,
} from "./constants";
import { localControllerUrl } from "./creation";
import {
  BrowserControlProtocolError,
  BrowserControlRequestError,
  BrowserControlTransportError,
} from "./errors";
import {
  controllerImageFrame,
  parseCurlResponseHeaders,
  parseEnvelope,
  parseHttpStatus,
  requestExposedController,
  requestExposedControllerBytes,
} from "./exposed-controller";
import {
  readBytes,
  readText,
  requirePlacementRequestSurface,
  runBestEffort,
  runChecked,
  writePrivateFile,
} from "./private-files";
import { curlConfigQuote } from "./shell";
import {
  type BrowserControlFrame,
  type BrowserControlPlacementSession,
  type ComputerControlFrame,
  type ControllerRequestTracker,
  type ExpectedBrowserFrameEvidence,
  type ExpectedComputerFrameEvidence,
  type FrameRequest,
  type JsonControllerRequest,
  checkControllerDispatch,
  controllerDispatchCheckpoint,
} from "./types";
import { boundedPort, boundedTimeout, parseUnsignedInteger, requireToken } from "./value-checks";
import { shellQuote } from "@opengeni/contracts/values";

/** Sends authenticated requests to the browser controller of one machine, over its exposed port or from inside the machine. @internal */
export class BrowserControlRequests {
  readonly port: number;
  protected readonly session: BrowserControlPlacementSession;
  protected readonly adminToken: string;
  private readonly timeoutMs: number;
  protected readonly nativeAuthority: { scopeId: string; scopeGeneration: string } | undefined;
  private readonly beforeLongRequest: ((timeoutMs: number) => void) | undefined;
  private readonly trackRequest: ControllerRequestTracker | undefined;

  constructor(
    session: BrowserControlPlacementSession,
    options: {
      adminToken: string;
      port?: number;
      timeoutMs?: number;
      nativeAuthority?: { scopeId: string; scopeGeneration: string };
      /** Called before a request whose own timeout is longer than the default
       * (a browser state transfer), so the caller can keep its own deadline
       * above it. */
      beforeLongRequest?: (timeoutMs: number) => void;
      /** Wraps each controller request, so the caller can refuse new ones and
       * know while one is still in flight. */
      trackRequest?: ControllerRequestTracker;
    },
  ) {
    requirePlacementRequestSurface(session);
    this.session = session;
    this.adminToken = requireToken(options.adminToken, "browser controller admin token");
    this.port = boundedPort(options.port ?? BROWSER_CONTROL_PORT);
    this.timeoutMs = boundedTimeout(options.timeoutMs ?? INTERACTION_REQUEST_TIMEOUT_MS);
    this.nativeAuthority = options.nativeAuthority;
    this.beforeLongRequest = options.beforeLongRequest;
    this.trackRequest = options.trackRequest;
  }

  /** True when the controller ships inside the placement's Opengeni agent
   *  (connected machines, attached devices, compute sandboxes) rather than a
   *  controller image pinned to this release. */
  controllerRunsInAgent(): boolean {
    return typeof this.session.ensureBrowserControl === "function";
  }

  async requestForSession(input: {
    method: "GET" | "POST" | "DELETE";
    path: string;
    token: string;
    body?: unknown;
    timeoutMs?: number;
  }): Promise<unknown> {
    return await this.requestJson(input);
  }

  async requestBytesForSession(input: {
    method: "GET";
    path: string;
    token: string;
    expectedFrameEvidence: ExpectedComputerFrameEvidence;
    timeoutMs?: number;
  }): Promise<ComputerControlFrame> {
    return (await this.requestBytes({ ...input, surface: "computer" })) as ComputerControlFrame;
  }

  async requestBrowserBytesForSession(input: {
    method: "GET";
    path: string;
    token: string;
    expectedFrameEvidence: ExpectedBrowserFrameEvidence;
    timeoutMs?: number;
  }): Promise<BrowserControlFrame> {
    return (await this.requestBytes({ ...input, surface: "browser" })) as BrowserControlFrame;
  }

  protected async requestJson(
    input: JsonControllerRequest,
    retryNativeEndpoint = true,
  ): Promise<unknown> {
    // One request (with its internal endpoint retry) is one tracked request.
    if (retryNativeEndpoint && this.trackRequest) {
      return await this.trackRequest(
        async (checkpoint) =>
          await controllerDispatchCheckpoint.run(
            checkpoint,
            async () => await this.requestJsonOnce(input, true),
          ),
      );
    }
    return await this.requestJsonOnce(input, retryNativeEndpoint);
  }

  private async requestJsonOnce(
    input: JsonControllerRequest,
    retryNativeEndpoint: boolean,
  ): Promise<unknown> {
    // Every send, including an endpoint retry, is one physical dispatch.
    checkControllerDispatch();
    if (input.timeoutMs !== undefined && input.timeoutMs > this.timeoutMs) {
      try {
        this.beforeLongRequest?.(input.timeoutMs);
      } catch {
        // Deadline bookkeeping never fails the request.
      }
    }
    // Image-backed placements expose browserd through the provider tunnel. Use
    // that actual data plane for control too: one authenticated HTTP request,
    // instead of materializing files and starting curl through the sandbox exec
    // API for every click or key. Connected machines keep their agent transport.
    if (!input.noWake && this.session.resolveExposedPort && !this.session.ensureBrowserControl) {
      try {
        const endpoint = await this.session.resolveExposedPort(this.port);
        // A prefixed proxy may rewrite Authorization, so a host-side Bearer
        // cannot be both the proxy key and the browserd admin token. Native `/`
        // tunnels host-fetch; a prefixed proxy uses in-box loopback curl. A
        // cached controller-only session has no exec, so host-fetching a
        // prefixed proxy would 401; throw a retryable transport error so the
        // caller invalidates and provisions.
        const hostFetchAllowed = exposedPortAllowsHostFetch(endpoint);
        const canExec = Boolean(this.session.exec || this.session.execCommand);
        if (!hostFetchAllowed && !canExec) {
          throw new BrowserControlTransportError(
            "cached browser controller endpoint cannot host-fetch a prefixed proxy",
          );
        }
        if (hostFetchAllowed) {
          try {
            // The endpoint lookup may resolve after the request stopped.
            checkControllerDispatch();
            return await requestExposedController(endpoint, input, this.timeoutMs);
          } catch (error) {
            if (
              retryNativeEndpoint &&
              input.method === "GET" &&
              error instanceof BrowserControlTransportError
            ) {
              return await this.requestJson(input, false);
            }
            throw error;
          }
        }
      } catch (error) {
        // A stopped request ends here, not on another transport.
        checkControllerDispatch();
        if (
          error instanceof BrowserControlRequestError ||
          error instanceof BrowserControlProtocolError ||
          error instanceof BrowserControlTransportError ||
          error instanceof RangeError
        ) {
          throw error;
        }
        if (!this.session.exec && !this.session.execCommand) {
          throw new BrowserControlTransportError(
            "cached browser controller endpoint is temporarily unavailable",
            { cause: error },
          );
        }
        // A placement with exec falls back to in-box curl when port discovery
        // fails.
      }
    }

    const native = await this.requestNative(input, BROWSER_CONTROL_MAX_JSON_BYTES);
    // An asleep, absent or older agent keeps its normal idle release. Never
    // fall through to a command or a file transfer: either would wake it.
    if (!native && input.noWake) return undefined;
    if (native) {
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(native.body);
      } catch (error) {
        throw new BrowserControlProtocolError("browser controller response is not UTF-8", {
          cause: error,
        });
      }
      return parseEnvelope(text, native.status);
    }

    if (
      this.session.execWithInput &&
      (input.body === undefined || Buffer.byteLength(JSON.stringify(input.body)) <= 32 * 1024)
    ) {
      try {
        const response = await this.requestStream(input, BROWSER_CONTROL_MAX_JSON_BYTES);
        return parseEnvelope(
          new TextDecoder("utf-8", { fatal: true }).decode(response.data),
          response.status,
        );
      } catch (error) {
        if (
          retryNativeEndpoint &&
          input.method === "GET" &&
          this.nativeAuthority &&
          this.session.ensureBrowserControl &&
          error instanceof BrowserControlTransportError
        ) {
          nativeControllerPorts.delete(nativeControllerKey(this.nativeAuthority));
          await this.controllerPort();
          return await this.requestJson(input, false);
        }
        throw error;
      } finally {
        await this.session.finalizeOpStreamOps?.().catch(() => undefined);
      }
    }

    const controllerPort = await this.controllerPort();
    const directory = `${CLIENT_ROOT}/${randomUUID()}`;
    const configPath = `${directory}/curl.conf`;
    const requestPath = `${directory}/request.json`;
    const responsePath = `${directory}/response.json`;
    const statusPath = `${directory}/status`;
    const exitPath = `${directory}/curl-exit`;
    const token = requireToken(input.token, "browser controller token");
    const timeoutMs = boundedTimeout(input.timeoutMs ?? this.timeoutMs);
    const url = localControllerUrl(controllerPort, input.path);
    const body = input.body === undefined ? undefined : JSON.stringify(input.body);
    try {
      checkControllerDispatch();
      await runChecked(
        this.session,
        `umask 077; install -d -m 0700 -- ${shellQuote(directory)}; printf '%s\\n' ${shellQuote(COMMAND_OK)}`,
        timeoutMs,
      );
      if (body !== undefined) {
        if (Buffer.byteLength(body) > BROWSER_CONTROL_MAX_JSON_BYTES) {
          throw new RangeError("browser controller request body is too large");
        }
        await writePrivateFile(
          this.session,
          { path: requestPath, content: body, createParents: false },
          timeoutMs,
        );
      }
      await writePrivateFile(
        this.session,
        {
          path: configPath,
          content: curlConfig({
            method: input.method,
            url,
            token,
            responsePath,
            ...(body === undefined ? {} : { requestPath }),
            timeoutMs,
          }),
          createParents: false,
        },
        timeoutMs,
      );
      // The request may have stopped during the setup above.
      checkControllerDispatch();
      await runChecked(
        this.session,
        `chmod 0600 -- ${shellQuote(configPath)}${body === undefined ? "" : ` ${shellQuote(requestPath)}`}; : > ${shellQuote(statusPath)}; curl --disable --config ${shellQuote(configPath)} > ${shellQuote(statusPath)}; curl_exit=$?; printf '%s' "$curl_exit" > ${shellQuote(exitPath)}; printf '%s\\n' ${shellQuote(COMMAND_OK)}`,
        timeoutMs,
      );
      const curlExit = parseUnsignedInteger(
        await readText(this.session, exitPath, 32, timeoutMs),
        "curl exit",
      );
      if (curlExit !== 0) {
        throw new BrowserControlTransportError(
          `browser controller transport failed (curl exit ${curlExit})`,
        );
      }
      const status = parseHttpStatus(await readText(this.session, statusPath, 32, timeoutMs));
      const responseText = await readText(
        this.session,
        responsePath,
        BROWSER_CONTROL_MAX_JSON_BYTES + 1,
        timeoutMs,
      );
      if (Buffer.byteLength(responseText) > BROWSER_CONTROL_MAX_JSON_BYTES) {
        throw new BrowserControlProtocolError("browser controller response is too large");
      }
      return parseEnvelope(responseText, status);
    } catch (error) {
      // A stopped request ends with its abandonment, not a transport error.
      checkControllerDispatch();
      if (
        error instanceof BrowserControlRequestError ||
        error instanceof BrowserControlProtocolError ||
        error instanceof RangeError
      ) {
        throw error;
      }
      if (error instanceof BrowserControlTransportError) {
        if (
          retryNativeEndpoint &&
          input.method === "GET" &&
          this.nativeAuthority &&
          this.session.ensureBrowserControl
        ) {
          nativeControllerPorts.delete(nativeControllerKey(this.nativeAuthority));
          await this.controllerPort();
          return await this.requestJson(input, false);
        }
        throw error;
      }
      throw new BrowserControlTransportError("browser controller request transport failed", {
        cause: error,
      });
    } finally {
      await runBestEffort(this.session, `rm -rf -- ${shellQuote(directory)}`);
      await this.session.finalizeOpStreamOps?.().catch(() => undefined);
    }
  }

  private async requestBytes(
    input: FrameRequest,
    retryNativeEndpoint = true,
  ): Promise<ComputerControlFrame | BrowserControlFrame> {
    if (retryNativeEndpoint && this.trackRequest) {
      return await this.trackRequest(
        async (checkpoint) =>
          await controllerDispatchCheckpoint.run(
            checkpoint,
            async () => await this.requestBytesOnce(input, true),
          ),
      );
    }
    return await this.requestBytesOnce(input, retryNativeEndpoint);
  }

  private async requestBytesOnce(
    input: FrameRequest,
    retryNativeEndpoint: boolean,
  ): Promise<ComputerControlFrame | BrowserControlFrame> {
    checkControllerDispatch();
    if (this.session.resolveExposedPort && !this.session.ensureBrowserControl) {
      try {
        const endpoint = await this.session.resolveExposedPort(this.port);
        const hostFetchAllowed = exposedPortAllowsHostFetch(endpoint);
        const canExec = Boolean(this.session.exec || this.session.execCommand);
        if (!hostFetchAllowed && !canExec) {
          throw new BrowserControlTransportError(
            "cached browser controller endpoint cannot host-fetch a prefixed proxy",
          );
        }
        if (hostFetchAllowed) {
          try {
            checkControllerDispatch();
            return await requestExposedControllerBytes(endpoint, input, this.timeoutMs);
          } catch (error) {
            if (retryNativeEndpoint && error instanceof BrowserControlTransportError) {
              return await this.requestBytes(input, false);
            }
            throw error;
          }
        }
      } catch (error) {
        checkControllerDispatch();
        if (
          error instanceof BrowserControlRequestError ||
          error instanceof BrowserControlProtocolError ||
          error instanceof BrowserControlTransportError ||
          error instanceof RangeError
        ) {
          throw error;
        }
        if (!this.session.exec && !this.session.execCommand) {
          throw new BrowserControlTransportError(
            "cached browser controller endpoint is temporarily unavailable",
            { cause: error },
          );
        }
      }
    }

    const nativeFrame = await this.requestNative(
      input,
      input.surface === "browser" ? 24 * 1024 * 1024 : COMPUTER_SCREENSHOT_MAX_BYTES,
    );
    if (nativeFrame) {
      if (nativeFrame.status < 200 || nativeFrame.status >= 300) {
        parseEnvelope(new TextDecoder().decode(nativeFrame.body), nativeFrame.status);
        throw new BrowserControlProtocolError("browser controller image response is invalid");
      }
      return controllerImageFrame(nativeFrame.body, nativeFrame.headers, input);
    }

    if (this.session.execWithInput) {
      try {
        const response = await this.requestStream(
          input,
          input.surface === "browser" ? 24 * 1024 * 1024 : COMPUTER_SCREENSHOT_MAX_BYTES,
        );
        if (response.status < 200 || response.status >= 300) {
          parseEnvelope(new TextDecoder().decode(response.data), response.status);
          throw new BrowserControlProtocolError("browser controller image response is invalid");
        }
        return controllerImageFrame(response.data, response.headers, input);
      } catch (error) {
        if (
          retryNativeEndpoint &&
          this.nativeAuthority &&
          this.session.ensureBrowserControl &&
          error instanceof BrowserControlTransportError
        ) {
          nativeControllerPorts.delete(nativeControllerKey(this.nativeAuthority));
          await this.controllerPort();
          return await this.requestBytes(input, false);
        }
        throw error;
      } finally {
        await this.session.finalizeOpStreamOps?.().catch(() => undefined);
      }
    }

    const controllerPort = await this.controllerPort();
    const directory = `${CLIENT_ROOT}/${randomUUID()}`;
    const configPath = `${directory}/curl.conf`;
    const responsePath = `${directory}/response.bin`;
    const responseHeadersPath = `${directory}/response.headers`;
    const statusPath = `${directory}/status`;
    const exitPath = `${directory}/curl-exit`;
    const token = requireToken(input.token, "browser controller token");
    const timeoutMs = boundedTimeout(input.timeoutMs ?? this.timeoutMs);
    const url = localControllerUrl(controllerPort, input.path);
    try {
      checkControllerDispatch();
      await runChecked(
        this.session,
        `umask 077; install -d -m 0700 -- ${shellQuote(directory)}; printf '%s\n' ${shellQuote(COMMAND_OK)}`,
        timeoutMs,
      );
      await writePrivateFile(
        this.session,
        {
          path: configPath,
          content: curlConfig({
            method: input.method,
            url,
            token,
            responsePath,
            responseHeadersPath,
            timeoutMs,
          }),
          createParents: false,
        },
        timeoutMs,
      );
      checkControllerDispatch();
      await runChecked(
        this.session,
        `chmod 0600 -- ${shellQuote(configPath)}; : > ${shellQuote(statusPath)}; curl --disable --config ${shellQuote(configPath)} > ${shellQuote(statusPath)}; curl_exit=$?; printf '%s' "$curl_exit" > ${shellQuote(exitPath)}; printf '%s\n' ${shellQuote(COMMAND_OK)}`,
        timeoutMs,
      );
      const curlExit = parseUnsignedInteger(
        await readText(this.session, exitPath, 32, timeoutMs),
        "curl exit",
      );
      if (curlExit !== 0) {
        throw new BrowserControlTransportError(
          `browser controller transport failed (curl exit ${curlExit})`,
        );
      }
      const status = parseHttpStatus(await readText(this.session, statusPath, 32, timeoutMs));
      if (status < 200 || status >= 300) {
        const responseText = await readText(
          this.session,
          responsePath,
          BROWSER_CONTROL_MAX_JSON_BYTES + 1,
          timeoutMs,
        );
        parseEnvelope(responseText, status);
        throw new BrowserControlProtocolError("browser controller image response is invalid");
      }
      const headers = parseCurlResponseHeaders(
        await readText(this.session, responseHeadersPath, 64 * 1024, timeoutMs),
      );
      const data = await readBytes(
        this.session,
        responsePath,
        input.surface === "browser" ? 24 * 1024 * 1024 : COMPUTER_SCREENSHOT_MAX_BYTES,
        timeoutMs,
      );
      return controllerImageFrame(data, headers, input);
    } catch (error) {
      checkControllerDispatch();
      if (
        error instanceof BrowserControlRequestError ||
        error instanceof BrowserControlProtocolError ||
        error instanceof RangeError
      ) {
        throw error;
      }
      if (error instanceof BrowserControlTransportError) {
        if (retryNativeEndpoint && this.nativeAuthority && this.session.ensureBrowserControl) {
          nativeControllerPorts.delete(nativeControllerKey(this.nativeAuthority));
          await this.controllerPort();
          return await this.requestBytes(input, false);
        }
        throw error;
      }
      throw new BrowserControlTransportError("browser controller image transport failed", {
        cause: error,
      });
    } finally {
      await runBestEffort(this.session, `rm -rf -- ${shellQuote(directory)}`);
      await this.session.finalizeOpStreamOps?.().catch(() => undefined);
    }
  }

  private async requestStream(
    input: { method: string; path: string; token: string; body?: unknown; timeoutMs?: number },
    maxBytes: number,
  ): Promise<ReturnType<typeof parseControllerStreamResponse>> {
    const port = await this.controllerPort();
    const request = controllerStreamRequest({
      method: input.method,
      url: localControllerUrl(port, input.path),
      token: requireToken(input.token, "browser controller token"),
      ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
      timeoutMs: boundedTimeout(input.timeoutMs ?? this.timeoutMs),
      maxBytes,
      host: this.session.controllerHostOs?.() ?? "posix",
    });
    try {
      checkControllerDispatch();
      const result = await this.session.execWithInput!({
        cmd: request.cmd,
        stdin: request.stdin,
        shell: request.shell,
        login: false,
        workdir: placementControllerWorkdir(this.session),
      });
      if (result.exitCode !== 0 || result.stdout === undefined) {
        throw new BrowserControlTransportError("browser controller command failed");
      }
      return parseControllerStreamResponse(result.stdout, request.marker, maxBytes);
    } catch (error) {
      checkControllerDispatch();
      if (error instanceof RangeError || error instanceof BrowserControlTransportError) throw error;
      throw new BrowserControlTransportError("browser controller request transport failed", {
        cause: error,
      });
    }
  }

  private async controllerPort(): Promise<number> {
    if (!this.nativeAuthority || !this.session.ensureBrowserControl) return this.port;
    return await this.ensureControllerPort(false);
  }

  /** The agent-native transport: one in-process loopback request on the
   * Connected Machine, addressed by authority scope, with no process started.
   * Null when the placement does not serve it; the caller then keeps its
   * command transport. A controller that is not running receives nothing, so
   * it is ensured and the request sent once more whatever its method, except
   * for a no-wake request, which never starts or retries anything. */
  private async requestNative(
    input: JsonControllerRequest,
    maxResponseBytes: number,
    retry = true,
  ): Promise<{ status: number; headers: Map<string, string>; body: Uint8Array } | null> {
    const authority = this.nativeAuthority;
    if (!authority || !this.session.browserControlHttp || !this.session.ensureBrowserControl) {
      return null;
    }
    const method = input.method;
    if (method !== "GET" && method !== "POST" && method !== "PUT" && method !== "DELETE") {
      throw new BrowserControlProtocolError("browser controller request method is invalid");
    }
    // Validates the path exactly as the command transport does.
    localControllerUrl(this.port, input.path);
    const body =
      input.body === undefined ? undefined : new TextEncoder().encode(JSON.stringify(input.body));
    if (body !== undefined && body.byteLength > BROWSER_CONTROL_MAX_JSON_BYTES) {
      throw new RangeError("browser controller request body is too large");
    }
    let outcome: BrowserControlHttpOutcome;
    // Each send (and the resend after starting the controller) is a dispatch.
    checkControllerDispatch();
    try {
      outcome = await this.session.browserControlHttp({
        ...(input.noWake ? { noWake: true } : {}),
        scopeId: authority.scopeId,
        scopeGeneration: authority.scopeGeneration,
        method,
        path: input.path,
        bearerToken: requireToken(input.token, "browser controller token"),
        ...(body === undefined ? {} : { body }),
        timeoutMs: boundedTimeout(input.timeoutMs ?? this.timeoutMs),
        maxResponseBytes,
      });
    } catch (error) {
      if (input.noWake && isAgentNotAnswered(error)) return null;
      if (!input.noWake && retry && method === "GET") {
        await this.ensureControllerPort(true);
        return await this.requestNative(input, maxResponseBytes, false);
      }
      throw new BrowserControlTransportError("browser controller request transport failed", {
        cause: error,
      });
    }
    if (outcome.kind === "unsupported") return null;
    if (outcome.kind === "controller_absent") {
      if (input.noWake) return null;
      if (!retry) throw new BrowserControlTransportError("browser controller is not running");
      await this.ensureControllerPort(true);
      return await this.requestNative(input, maxResponseBytes, false);
    }
    return outcome;
  }

  private async ensureControllerPort(replace: boolean): Promise<number> {
    if (!this.nativeAuthority || !this.session.ensureBrowserControl) return this.port;
    const key = nativeControllerKey(this.nativeAuthority);
    if (replace) nativeControllerPorts.delete(key);
    const cached = nativeControllerPorts.get(key);
    if (cached !== undefined) return cached;
    // Starting the controller acts on the sandbox.
    checkControllerDispatch();
    const ensured = await this.session.ensureBrowserControl({
      scopeId: this.nativeAuthority.scopeId,
      scopeGeneration: this.nativeAuthority.scopeGeneration,
      adminToken: this.adminToken,
      allowedOrigins: [],
    });
    const port = boundedPort(ensured.port);
    nativeControllerPorts.set(key, port);
    return port;
  }
}

export function nativeControllerKey(authority: {
  scopeId: string;
  scopeGeneration: string;
}): string {
  return `${authority.scopeId}\u0000${authority.scopeGeneration}`;
}

function curlConfig(input: {
  method: string;
  url: string;
  token: string;
  responsePath: string;
  responseHeadersPath?: string;
  requestPath?: string;
  timeoutMs: number;
}): string {
  const seconds = Math.max(1, Math.ceil(input.timeoutMs / 1_000));
  return [
    "silent",
    "show-error",
    `noproxy = ${curlConfigQuote("*")}`,
    `connect-timeout = ${Math.min(seconds, 15)}`,
    `max-time = ${seconds}`,
    `request = ${curlConfigQuote(input.method)}`,
    `url = ${curlConfigQuote(input.url)}`,
    `header = ${curlConfigQuote(`Authorization: Bearer ${input.token}`)}`,
    ...(input.requestPath
      ? [
          `header = ${curlConfigQuote("Content-Type: application/json")}`,
          `data-binary = ${curlConfigQuote(`@${input.requestPath}`)}`,
        ]
      : []),
    `output = ${curlConfigQuote(input.responsePath)}`,
    ...(input.responseHeadersPath
      ? [`dump-header = ${curlConfigQuote(input.responseHeadersPath)}`]
      : []),
    `write-out = ${curlConfigQuote("%{http_code}")}`,
    "",
  ].join("\n");
}
