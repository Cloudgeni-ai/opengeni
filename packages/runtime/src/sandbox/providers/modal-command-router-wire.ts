import { Client, Metadata, credentials, status, type ServiceError } from "@grpc/grpc-js";
import { createHash } from "node:crypto";
import protobuf from "protobufjs";
import { ModalCommandStartOutcomeUnknownError } from "./modal-command-start-errors";
import { ProviderCommandStartRejectedError } from "../provider-command-session";

// Narrow wire projection of Modal 0.9.0's task_command_router.proto. The public
// SDK does not expose resumable byte offsets or cancellable command RPCs. Keep
// this boundary pinned and exercise it against an actual gRPC server in tests.
// Neither the JWT nor the router URL belongs in a durable command locator.
export const modalRouterWire = protobuf.parse(`syntax = "proto3";
message Identity { string task_id = 1; string exec_id = 2; }
message Pty {
  bool enabled = 1; uint32 winsz_rows = 2; uint32 winsz_cols = 3;
  string env_term = 4; string env_colorterm = 5; string env_term_program = 6;
  int32 pty_type = 7; bool no_terminate_on_idle_stdin = 8;
}
message Start {
  string task_id = 1; string exec_id = 2; repeated string command_args = 3;
  int32 stdout_config = 4; int32 stderr_config = 5;
  optional uint32 timeout_secs = 6; optional string workdir = 7;
  repeated string secret_ids = 8; optional Pty pty_info = 9;
  bool runtime_debug = 10; string container_id = 11; map<string,string> env = 12;
}
message Read {
  string task_id = 1; string exec_id = 2; uint64 offset = 3; int32 file_descriptor = 4;
}
message Data { bytes data = 1; }
message Poll { optional int32 code = 1; optional int32 signal = 2; }
message Write {
  string task_id = 1; string exec_id = 2; uint64 offset = 3; bytes data = 4; bool eof = 5;
}
message Empty {}
`).root;

const prefix = "/modal.task_command_router.TaskCommandRouter/";
// The frozen identity of the Start encoding recipe, not the installed
// protobufjs version. Descriptors carry it, their fingerprint hashes it, and
// @opengeni/contracts accepts exactly this literal, so a protobufjs upgrade
// that encodes Start to the same bytes keeps it (7.6.6 does; the wire tests
// pin the bytes and the fingerprint and fail otherwise). Revise it only for an
// encoder that changes either, expand then contract: first release a contract
// that accepts both identities, then emit the new one.
const startEncoderVersion = "protobufjs@7.6.5";
// Fingerprint of this local schema and encoding recipe, not an attestation of
// transmitted bytes. Unary RPC serialization still re-encodes the snapshot;
// protobufjs map iteration is not a universal canonical encoding.
const startEncoderFingerprint = `sha256:${createHash("sha256")
  .update(
    JSON.stringify({
      encoderVersion: startEncoderVersion,
      schema: modalRouterWire.toJSON(),
      encoding: "Start.encode(Start.fromObject(value)).finish()",
    }),
  )
  .digest("hex")}`;
/** Upper bound on one stream's bytes per read. A command's exit is reported
 * only after both streams reach EOF, and after its turn ends the reaper reads
 * once per sweep, so a small page left finished large-output commands running
 * for hours. Invalid UTF-8 can decode to three bytes per input byte, so 1 MiB
 * stays below the 4 MiB per-stream capture bound after decoding. */
export const MODAL_ROUTER_READ_PAGE_BYTES = 1024 * 1024;
/** Longest wait one router output read accepts. Longer waits are split. */
export const MODAL_ROUTER_READ_MAX_WAIT_MS = 50_000;
const maxWireBytes = 4 * 1024 * 1024;

/** Modal's DNS answers TXT queries for a task router name with NXDOMAIN, not
 * NODATA. A caching resolver then denies the whole name, including its A
 * record, for seconds. gRPC's default service-config TXT lookup on the first
 * router channel of a fresh box therefore made the next channel (the SDK's
 * first setup command) fail name resolution and stall the turn. Router channels
 * use no DNS service config, so never send that query. */
export const MODAL_ROUTER_CHANNEL_DNS_OPTIONS = Object.freeze({
  "grpc.service_config_disable_resolution": 1,
});

/** Only constructed at the authenticated Start RPC boundary. Transport loss,
 * deadline, cancellation and UNKNOWN are deliberately not rejection proof. */
export class ModalCommandStartRejectedError extends ProviderCommandStartRejectedError {
  constructor(
    readonly code: number,
    cause: unknown,
  ) {
    super(cause);
    this.name = "ModalCommandStartRejectedError";
  }
}

/** Only a local channel-readiness failure BEFORE TaskExecStart is issued can
 * prove that start was never dispatched. RPC status/details, even if they look
 * like a DNS resolver error, can originate from an accepting server. */
export class ModalCommandStartPreDispatchUnavailableError extends Error {
  private constructor(cause: Error) {
    super("Modal command router was not ready before Start dispatch", { cause });
    this.name = "ModalCommandStartPreDispatchUnavailableError";
  }

  /** The supplied operation must contain only read-only preparation, never
   * Start itself. Its transport failure therefore proves non-dispatch. */
  static async beforeDispatch<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      signal?.throwIfAborted();
      const code = (error as Partial<ServiceError> | null)?.code;
      if (
        error instanceof Error &&
        (code === status.UNAVAILABLE || code === status.DEADLINE_EXCEEDED)
      )
        throw new ModalCommandStartPreDispatchUnavailableError(error);
      throw error;
    }
  }

  static async ensureReady(client: Client, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", abort);
        if (signal?.aborted) reject(signal.reason);
        else if (error) reject(new ModalCommandStartPreDispatchUnavailableError(error));
        else resolve();
      };
      const abort = () => finish();
      signal?.addEventListener("abort", abort, { once: true });
      client.waitForReady(Date.now() + 5_000, finish);
      if (signal?.aborted) abort();
    });
  }
}

/** Local cancellation/closure before Start dispatch. This permits exact
 * never-started reservation settlement, NOT another launch or turn recovery. */
export class ModalCommandStartNotDispatchedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "Modal command Start was never dispatched", {
      cause,
    });
    this.name = "ModalCommandStartNotDispatchedError";
  }
}

export type ModalRouterIdentity = { taskId: string; execId: string };
export type ModalRouterAccess = { url: string; jwt: string };
export type ModalRouterStart = ModalRouterIdentity & {
  commandArgs: string[];
  workdir: string;
  env: Record<string, string>;
  ptyInfo?: {
    enabled: boolean;
    winszRows: number;
    winszCols: number;
    envTerm: string;
    ptyType: number;
    noTerminateOnIdleStdin: boolean;
  };
};

declare const preparedStartBrand: unique symbol;
/** An in-memory, single-use request on its issuing transport, NOT command
 * admission or durable dispatch authority. Copies/serialized identities cannot
 * be dispatched. The caller still owns authorization before physical Start. */
export type ModalRouterPreparedStart = Readonly<ModalRouterIdentity> & {
  readonly [preparedStartBrand]: true;
};

/** Nonsecret preflight integrity/correlation only. This recipe identifies ONLY
 * ['/bin/true'], /tmp, empty env, stdout/stderr config 1 and no PTY/extras.
 * It grants no dispatch, retry, settlement or readiness-completion authority.
 * Provider instance/namespace must come from a trusted original-context join. */
export type ModalRouterPreparedStartDescriptor = Readonly<ModalRouterIdentity> & {
  readonly descriptorProtocol: "modal-prepared-start-descriptor";
  readonly descriptorVersion: 1;
  readonly readinessRecipe: "modal-exec-readiness-bin-true-v1";
  readonly readinessRecipeVersion: 1;
  readonly startMessage: "Start";
  readonly rpcMethod: "/modal.task_command_router.TaskCommandRouter/TaskExecStart";
  readonly encoderVersion: "protobufjs@7.6.5";
  readonly preflight: Readonly<{
    encoding: "modal-start-protobuf-preflight-v1";
    sha256: string;
    byteLength: number;
    encoderFingerprint: string;
  }>;
};

type PreparedStartRequest = ModalRouterStart & { stdoutConfig: number; stderrConfig: number };

function isReadinessRequest(request: ModalRouterStart, snapshot: PreparedStartRequest): boolean {
  if (
    snapshot.commandArgs.length !== 1 ||
    snapshot.commandArgs[0] !== "/bin/true" ||
    snapshot.workdir !== "/tmp" ||
    Reflect.ownKeys(snapshot.env).length !== 0 ||
    snapshot.ptyInfo
  )
    return false;
  try {
    return Reflect.ownKeys(request).every((key) =>
      ["taskId", "execId", "commandArgs", "workdir", "env"].includes(key as string),
    );
  } catch {
    // A generic request may be a Proxy with an unreadable original shape.
    // Refuse description, not its otherwise valid existing Start behavior.
    return false;
  }
}

function prepareStartRequest(request: ModalRouterStart): {
  request: PreparedStartRequest;
  descriptor: ModalRouterPreparedStartDescriptor | undefined;
} {
  // Validate before protobuf's fromObject coercions and snapshot only the
  // supported request fields. Caller mutations must not substitute parameters
  // between preparation and the eventual dispatch boundary.
  const { taskId, execId, commandArgs, workdir, env, ptyInfo } = request;
  if (
    !taskId ||
    !execId ||
    !Array.isArray(commandArgs) ||
    !commandArgs.length ||
    typeof workdir !== "string" ||
    !env ||
    typeof env !== "object" ||
    Array.isArray(env)
  )
    throw new Error("Invalid Modal command Start request");
  const snapshot: PreparedStartRequest = {
    taskId,
    execId,
    commandArgs: [...commandArgs],
    workdir,
    env: { ...env },
    ...(ptyInfo
      ? {
          ptyInfo: {
            enabled: ptyInfo.enabled,
            winszRows: ptyInfo.winszRows,
            winszCols: ptyInfo.winszCols,
            envTerm: ptyInfo.envTerm,
            ptyType: ptyInfo.ptyType,
            noTerminateOnIdleStdin: ptyInfo.noTerminateOnIdleStdin,
          },
        }
      : {}),
    stdoutConfig: 1,
    stderrConfig: 1,
  };
  if (modalRouterWire.lookupType("Start").verify(snapshot))
    throw new Error("Invalid Modal command Start request");
  const preflight = encode("Start", snapshot);
  if (preflight.length > maxWireBytes)
    throw new Error("Modal command Start request exceeds the wire limit");
  Object.freeze(snapshot.commandArgs);
  Object.freeze(snapshot.env);
  if (snapshot.ptyInfo) Object.freeze(snapshot.ptyInfo);
  Object.freeze(snapshot);
  // Unsupported descriptions must not narrow generic preparation/dispatch.
  // Inspect the original shape as well: ignored extra input fields must never
  // acquire the fixed readiness recipe merely because the snapshot drops them.
  const descriptor: ModalRouterPreparedStartDescriptor | undefined = isReadinessRequest(
    request,
    snapshot,
  )
    ? Object.freeze({
        taskId: snapshot.taskId,
        execId: snapshot.execId,
        descriptorProtocol: "modal-prepared-start-descriptor",
        descriptorVersion: 1,
        readinessRecipe: "modal-exec-readiness-bin-true-v1",
        readinessRecipeVersion: 1,
        startMessage: "Start",
        rpcMethod: "/modal.task_command_router.TaskCommandRouter/TaskExecStart",
        encoderVersion: startEncoderVersion,
        preflight: Object.freeze({
          encoding: "modal-start-protobuf-preflight-v1",
          sha256: createHash("sha256").update(preflight).digest("hex"),
          byteLength: preflight.length,
          encoderFingerprint: startEncoderFingerprint,
        }),
      })
    : undefined;
  return { request: snapshot, descriptor };
}

function encode(type: string, value: object): Buffer {
  const codec = modalRouterWire.lookupType(type);
  return Buffer.from(codec.encode(codec.fromObject(value)).finish());
}

/** A single authenticated transport, owned and closed by its command adapter.
 * Reads may stop at a byte boundary because the next read resumes at that exact
 * offset. Mutations are never retried by this layer, including ambiguous starts.
 */
export class ModalCommandRouterWire {
  private readonly client: Client;
  private readonly metadata: Metadata;
  readonly #preparedStarts = new WeakMap<
    ModalRouterPreparedStart,
    {
      request: PreparedStartRequest;
      descriptor: ModalRouterPreparedStartDescriptor | undefined;
      spent: boolean;
    }
  >();
  private closed = false;
  constructor(access: ModalRouterAccess, trustedRoots?: Buffer) {
    const url = new URL(access.url);
    if (url.protocol !== "https:" || url.username || url.password || !access.jwt)
      throw new Error("Modal command router requires authenticated TLS");
    // URL.host elides HTTPS's default :443; use the actual normalized gRPC
    // target for both the resolver and the authenticated TLS transport.
    this.client = new Client(
      `${url.hostname}:${url.port || "443"}`,
      credentials.createSsl(trustedRoots),
      {
        "grpc.max_receive_message_length": maxWireBytes,
        "grpc.max_send_message_length": maxWireBytes,
        "grpc.enable_retries": 0,
        ...MODAL_ROUTER_CHANNEL_DNS_OPTIONS,
        // The HTTP/2 default 64 KiB window caps one read at 64 KiB per round
        // trip. Two pages lets stdout and stderr each fill a page in one trip
        // while bounding bytes discarded when a full read cancels its stream.
        "grpc-node.flow_control_window": 2 * MODAL_ROUTER_READ_PAGE_BYTES,
      },
    );
    this.metadata = new Metadata();
    this.metadata.set("authorization", `Bearer ${access.jwt}`);
  }

  close(): void {
    this.closed = true;
    this.client.close();
  }

  private async unary(
    method: "TaskExecStart" | "TaskExecStdinWrite" | "TaskExecPoll",
    requestType: string,
    responseType: string,
    request: object,
    signal?: AbortSignal,
  ): Promise<protobuf.Message> {
    signal?.throwIfAborted();
    if (this.closed) throw new Error("Modal command router is closed");
    return await new Promise((resolve, reject) => {
      const call = this.client.makeUnaryRequest(
        prefix + method,
        (value: object) => encode(requestType, value),
        (bytes) => modalRouterWire.lookupType(responseType).decode(bytes),
        request,
        this.metadata,
        { deadline: Date.now() + 30_000 },
        (error, result) => {
          signal?.removeEventListener("abort", abort);
          if (signal?.aborted) reject(signal.reason);
          else if (error) reject(error);
          else if (result) resolve(result);
          else reject(new Error("Modal command router returned no response"));
        },
      );
      const abort = () => call.cancel();
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    });
  }

  /** Read-only transport preparation. It sends neither Start nor stdin and
   * does not invoke a caller's dispatch/admission callback. Prevalidation is not
   * wire proof: gRPC still serializes at RPC invocation after dispatch begins. */
  async prepareStart(
    request: ModalRouterStart,
    signal?: AbortSignal,
  ): Promise<ModalRouterPreparedStart> {
    try {
      signal?.throwIfAborted();
      if (this.closed) throw new Error("Modal command router is closed");
      const { request: snapshot, descriptor } = prepareStartRequest(request);
      await ModalCommandStartPreDispatchUnavailableError.ensureReady(this.client, signal);
      signal?.throwIfAborted();
      if (this.closed) throw new Error("Modal command router is closed");
      const prepared = Object.freeze({
        taskId: snapshot.taskId,
        execId: snapshot.execId,
      }) as ModalRouterPreparedStart;
      this.#preparedStarts.set(prepared, { request: snapshot, descriptor, spent: false });
      return prepared;
    } catch (error) {
      if (this.closed)
        throw new ModalCommandStartNotDispatchedError(
          new Error("Modal command router is closed", { cause: error }),
        );
      if (error instanceof ModalCommandStartPreDispatchUnavailableError) throw error;
      throw new ModalCommandStartNotDispatchedError(error);
    }
  }

  /** Passive, synchronous read on the same open issuing transport. Neither
   * consumes the handle nor performs readiness/encoding/RPC/callback work.
   * Every refusal is generic: no genuine non-dispatch or recovery proof. */
  describePreparedStart(prepared: ModalRouterPreparedStart): ModalRouterPreparedStartDescriptor {
    const entry = this.#preparedStarts.get(prepared);
    if (this.closed || !entry || entry.spent || !entry.descriptor)
      throw new Error("Invalid, unsupported or unavailable Modal prepared Start descriptor");
    return entry.descriptor;
  }

  /** No readiness, route lookup or retry here. Consume the authentic local
   * handle synchronously before RPC, including when cancellation/closure wins.
   * Once spent it never resets, even if no acknowledgement was received. */
  async dispatchPreparedStart(
    prepared: ModalRouterPreparedStart,
    signal?: AbortSignal,
  ): Promise<void> {
    const entry = this.#preparedStarts.get(prepared);
    if (!entry || entry.spent)
      // An invalid/spent reference is not proof that an earlier Start was never
      // dispatched, and must not acquire a retry/settlement error brand.
      throw new Error("Invalid or consumed Modal prepared Start handle");
    entry.spent = true;
    try {
      signal?.throwIfAborted();
      if (this.closed) throw new Error("Modal command router is closed");
    } catch (error) {
      throw new ModalCommandStartNotDispatchedError(error);
    }
    const request = entry.request;
    try {
      await this.unary("TaskExecStart", "Start", "Empty", request, signal);
    } catch (error) {
      const code = (error as Partial<ServiceError> | null)?.code;
      if (
        typeof code === "number" &&
        [
          status.INVALID_ARGUMENT,
          status.NOT_FOUND,
          status.PERMISSION_DENIED,
          status.UNAUTHENTICATED,
          status.UNIMPLEMENTED,
        ].includes(code)
      )
        throw new ModalCommandStartRejectedError(code, error);
      throw new ModalCommandStartOutcomeUnknownError(request.taskId, request.execId, error);
    }
  }

  async start(request: ModalRouterStart, signal?: AbortSignal): Promise<void> {
    const prepared = await this.prepareStart(request, signal);
    await this.dispatchPreparedStart(prepared, signal);
  }

  async write(
    identity: ModalRouterIdentity,
    offset: number,
    data: Uint8Array,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw new Error("Invalid Modal stdin byte offset");
    await this.unary(
      "TaskExecStdinWrite",
      "Write",
      "Empty",
      { ...identity, offset, data, eof: false },
      signal,
    );
  }

  async poll(identity: ModalRouterIdentity, signal?: AbortSignal): Promise<number | null> {
    const value = await this.unary("TaskExecPoll", "Identity", "Poll", identity, signal);
    const decoded = modalRouterWire.lookupType("Poll").toObject(value) as {
      code?: number;
      signal?: number;
    };
    if (decoded.code !== undefined) return decoded.code;
    if (decoded.signal !== undefined) return 128 + decoded.signal;
    return null;
  }

  async read(
    identity: ModalRouterIdentity,
    stream: "stdout" | "stderr",
    offset: number,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<{ bytes: Buffer; eof: boolean }> {
    signal?.throwIfAborted();
    if (this.closed) throw new Error("Modal command router is closed");
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isFinite(waitMs) ||
      waitMs < 0 ||
      waitMs > MODAL_ROUTER_READ_MAX_WAIT_MS
    )
      throw new Error("Invalid Modal output read bounds");
    const chunks: Buffer[] = [];
    let length = 0;
    let limited = false;
    return await new Promise((resolve, reject) => {
      const call = this.client.makeServerStreamRequest(
        prefix + "TaskExecStdioRead",
        (value: object) => encode("Read", value),
        (bytes) =>
          modalRouterWire.lookupType("Data").decode(bytes) as protobuf.Message & {
            data: Uint8Array;
          },
        { ...identity, offset, fileDescriptor: stream === "stdout" ? 0 : 1 },
        this.metadata,
        { deadline: Date.now() + Math.max(1, waitMs) },
      );
      const abort = () => call.cancel();
      const finish = (eof: boolean, error?: unknown) => {
        signal?.removeEventListener("abort", abort);
        if (signal?.aborted) reject(signal.reason);
        else if (error) reject(error);
        else resolve({ bytes: Buffer.concat(chunks, length), eof });
      };
      call.on("data", (value: { data: Uint8Array }) => {
        if (limited) return;
        const part = Buffer.from(value.data).subarray(0, MODAL_ROUTER_READ_PAGE_BYTES - length);
        if (part.length) {
          chunks.push(part);
          length += part.length;
        }
        if (length === MODAL_ROUTER_READ_PAGE_BYTES) {
          limited = true;
          call.cancel();
        }
      });
      call.once("error", (error: ServiceError) => {
        if ((limited && error.code === status.CANCELLED) || error.code === status.DEADLINE_EXCEEDED)
          finish(false);
        else finish(false, error);
      });
      call.once("end", () => finish(!limited));
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    });
  }
}
