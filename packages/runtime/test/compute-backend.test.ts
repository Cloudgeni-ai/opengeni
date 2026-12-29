import { afterEach, describe, expect, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import {
  ControlRequest,
  ControlResponse,
  ErrorCode,
  OpLostReason,
  OpState,
  type OpStatus,
} from "@opengeni/agent-proto";
import {
  BrowserControlClient,
  ComputeControlClient,
  ComputeControlError,
  ComputeSandboxClient,
  ComputeSandboxSession,
  ComputeWakeGate,
  ComputeWakingControlRpc,
  computeSandboxSizeOf,
  establishedSandboxSizeBilling,
  type ComputeCreateShape,
  MockAgentResponder,
  NatsControlRpc,
  SandboxConfigError,
  SandboxExactResumeInstanceUnavailableError,
  SelfhostedControlError,
  classifyProviderSandboxFailure,
  isProviderSandboxGoneDuringRoutedOperation,
  negotiateCapabilities,
  offlineControlResponse,
  usesAgentTransport,
  type ComputeAgentConnection,
  type ComputeAgentPlane,
  type UnresponsiveAgentRecovery,
  type UnresponsiveComputeMachine,
  renderSelfhostedFault,
  type ControlRpc,
  type NatsRequestConnection,
  sweepComputeOrphans,
  createComputeOrphanSweepProgress,
  reconcileStaleComputeEnrollments,
  serializeEstablishedSandboxEnvelope,
  wakeComputeSandboxOnNoResponders,
  buildComputeEnvironmentTemplate,
  computeEnvironmentTemplateName,
  resolveComputeProviderBinding,
} from "../src/sandbox";
import {
  COMPUTE_ORPHAN_SWEEP_BATCH,
  COMPUTE_ORPHAN_SWEEP_LIMIT,
} from "../src/sandbox/compute/orphans";
import {
  COMPUTE_BINDING_FAILURE_CACHE_MS,
  computeProvider,
} from "../src/sandbox/providers/compute";
import {
  AGENT_UNRESPONSIVE_DETAIL_KEY,
  AGENT_UNRESPONSIVE_MACHINE_DETAIL_KEY,
  AGENT_UNRESPONSIVE_RECOVERY_DETAIL_KEY,
  CONNECTION_REPLACED_DETAIL_KEY,
  NEVER_SENT_DETAIL_KEY,
  RESPONDER_WAIT_EXHAUSTED_DETAIL_KEY,
} from "../src/sandbox/selfhosted/control-rpc";
import {
  AGENT_UNANSWERED_HEADER,
  ANSWER_IF_FULL_HEADER,
  NO_WAKE_HEADER,
} from "../src/sandbox/selfhosted/control-replay";
import {
  runWithToolCallCorrelation,
  type RemoteOperationControl,
} from "../src/sandbox/op-correlation";
import { selfhostedFaultContext } from "../src/sandbox/selfhosted/fault-rendering";
import { applyDiff } from "@openai/agents";
import { Manifest } from "@openai/agents/sandbox";
import { setSelfhostedApplyDiff } from "../src/sandbox/selfhosted/session/apply-diff";
import { fileContentDigest } from "../src/sandbox/selfhosted/file-transfer";
import { FakeOpRunner, InMemoryOpStreamTransport } from "../src/sandbox/selfhosted/op-testing";

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const ACCOUNT = "22222222-2222-4222-8222-222222222222";
const GROUP = "33333333-3333-4333-8333-333333333333";
const RELAY = { host: "relay.test", port: 443, tls: true } as const;
const GATEWAY = "wss://gateway.test/v1/compute/agent-link";

type FakeSandbox = {
  id: string;
  body: Record<string, unknown>;
  createdMs?: number;
};

/** An in-process fake of the control service HTTP API (the subset Opengeni uses). */
class FakeControlService {
  readonly boxes = new Map<string, FakeSandbox>();
  /** request_id -> sandbox id, kept after a delete (410 request_gone). */
  readonly requestIds = new Map<string, string>();
  readonly requests: Array<{ method: string; path: string; body: unknown; apiKey: string | null }> =
    [];
  wakes = 0;
  /** How long each wake took its host (µs): under a second, the box was running. */
  wakeWaitedUs = 10;
  restarts = 0;
  /** Answer every wake `503 unavailable`, as a control service without
   *  room to move a box does once its wait for room ends. */
  failWakes = false;
  /** Refuse every restart: as unavailable (`503`, which does not prove that
   *  nothing was restarted) or as busy (`409`, nothing was). */
  failRestarts: false | "unavailable" | "busy" = false;
  /** Answer the next N creates with this status before succeeding. */
  failCreates: number[] = [];
  /** Refuse the next create as invalid with this message. */
  refuseCreate: string | null = null;
  /** Refuse every create asking for more memory than this, as no host has
   *  room for it (`503 no_capacity`). */
  maxPlaceableMemoryMib: number | null = null;
  /** Make the sandbox but never answer a create (every attempt is a 504). */
  loseCreateAnswers = false;
  /** Fail request lookups and deletes (the control service is unreachable for cleanup). */
  failCleanup = false;
  /** Sandboxes whose delete never answers until the client gives up. */
  readonly stallDeletes = new Set<string>();
  /** Sandboxes whose delete always fails. */
  readonly failDeletes = new Set<string>();
  /** The team's templates, by id. */
  readonly templates = new Map<
    string,
    { id: string; name?: string; image: string; source: string }
  >();
  private readonly stalls = new Set<() => void>();
  private readonly server: ReturnType<typeof Bun.serve>;
  /** Called when the control service wakes a sandbox. */
  onWake: (box: FakeSandbox) => unknown = () => {};
  onState?: (box: FakeSandbox) => Response;
  onCreate: (box: FakeSandbox) => void = () => {};
  /** Called when the control service restarts a sandbox. */
  onRestart: (box: FakeSandbox) => void = () => {};

  constructor() {
    this.server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        const text =
          request.method === "GET" || request.method === "DELETE" ? "" : await request.text();
        const body = text ? JSON.parse(text) : undefined;
        this.requests.push({
          method: request.method,
          path: url.pathname + url.search,
          body,
          apiKey: request.headers.get("x-api-key"),
        });
        if (request.headers.get("x-api-key") !== "control-key") {
          return Response.json({ code: "unauthorized", message: "bad key" }, { status: 401 });
        }
        const parts = url.pathname.split("/").filter(Boolean);
        if (request.method === "GET" && url.pathname === "/v1/link/keys") {
          return Response.json({ team: "opengeni", keys: [] });
        }
        if (request.method === "GET" && parts[1] === "requests") {
          if (this.failCleanup) {
            return Response.json({ code: "unavailable", message: "down" }, { status: 503 });
          }
          const id = this.requestIds.get(parts[2] ?? "");
          if (!id) return Response.json({ code: "not_found", message: "none" }, { status: 404 });
          const box = this.boxes.get(id);
          if (!box)
            return Response.json({ code: "request_gone", message: "gone" }, { status: 410 });
          return Response.json(this.view(box));
        }
        if (parts[1] === "templates" && parts[2]) {
          const template = this.template(parts[2]);
          if (!template) {
            return Response.json(
              { code: "not_found", message: "no such template" },
              { status: 404 },
            );
          }
          if (request.method === "DELETE") {
            this.templates.delete(template.id);
            return new Response(null, { status: 204 });
          }
          return Response.json(this.templateView(template));
        }
        if (request.method === "GET" && url.pathname === "/v1/sandboxes") {
          const wanted = [...url.searchParams];
          return Response.json(
            [...this.boxes.values()]
              .filter((box) =>
                wanted.every(
                  ([key, value]) =>
                    (box.body.metadata as Record<string, string> | undefined)?.[key] === value,
                ),
              )
              .map((box) => this.view(box)),
          );
        }
        if (request.method === "POST" && url.pathname === "/v1/sandboxes") {
          const status = this.failCreates.shift();
          if (status) return Response.json({ code: "busy", message: "try again" }, { status });
          if (this.refuseCreate) {
            const message = this.refuseCreate;
            this.refuseCreate = null;
            return Response.json({ code: "invalid", message }, { status: 400 });
          }
          if (
            this.maxPlaceableMemoryMib !== null &&
            Number(body.memory_mib) > this.maxPlaceableMemoryMib
          ) {
            return Response.json(
              { code: "no_capacity", message: "no host has room" },
              { status: 503 },
            );
          }
          if (body.template && !this.template(body.template)) {
            return Response.json(
              { code: "invalid", message: `no such template: ${body.template}` },
              { status: 400 },
            );
          }
          const knownId = this.requestIds.get(body.request_id);
          let box = knownId ? this.boxes.get(knownId) : undefined;
          if (knownId && !box) {
            return Response.json({ code: "request_gone", message: "deleted" }, { status: 410 });
          }
          if (box && JSON.stringify(box.body) !== JSON.stringify(body)) {
            return Response.json(
              { code: "request_mismatch", message: "another body" },
              { status: 409 },
            );
          }
          if (!box) {
            box = { id: `sbx-${this.requestIds.size + 1}`, body, createdMs: Date.now() };
            this.boxes.set(box.id, box);
            this.requestIds.set(body.request_id, box.id);
            this.onCreate(box);
          }
          if (this.loseCreateAnswers) {
            return Response.json({ code: "unknown_outcome", message: "lost" }, { status: 504 });
          }
          return Response.json(this.view(box), { status: 201 });
        }
        const box = parts[2] ? this.boxes.get(parts[2]) : undefined;
        if (!box) return Response.json({ code: "not_found", message: "none" }, { status: 404 });
        if (request.method === "POST" && parts[3] === "templates") {
          if (body?.name && this.template(body.name)) {
            return Response.json(
              { code: "exists", message: `a template named ${body.name} exists` },
              { status: 409 },
            );
          }
          const template = {
            id: `tpl-${this.templates.size + 1}`,
            ...(body?.name ? { name: body.name as string } : {}),
            image: `captured-${this.templates.size + 1}`,
            source: box.id,
          };
          this.templates.set(template.id, template);
          return Response.json(this.templateView(template), { status: 201 });
        }
        if (request.method === "POST" && parts[3] === "restart") {
          this.restarts += 1;
          if (this.failRestarts) {
            return this.failRestarts === "unavailable"
              ? Response.json({ code: "unavailable", message: "host busy" }, { status: 503 })
              : Response.json({ code: "busy", message: "sandbox busy" }, { status: 409 });
          }
          this.onRestart(box);
          return Response.json(this.view(box));
        }
        if (request.method === "POST" && parts[3] === "wake") {
          this.wakes += 1;
          if (this.failWakes) {
            return Response.json({ code: "unavailable", message: "no room" }, { status: 503 });
          }
          await this.onWake(box);
          return Response.json({ waited_us: this.wakeWaitedUs, generation: 1, host: "h1" });
        }
        if (request.method === "GET" && parts[3] === "state" && this.onState) {
          return this.onState(box);
        }
        if (request.method === "GET") return Response.json(this.view(box));
        if (request.method === "DELETE") {
          if (this.stallDeletes.has(box.id)) {
            await new Promise<void>((resolve) => {
              this.stalls.add(resolve);
              request.signal.addEventListener("abort", () => resolve(), { once: true });
            });
            return Response.json({ code: "unavailable", message: "stalled" }, { status: 503 });
          }
          if (this.failCleanup || this.failDeletes.has(box.id)) {
            return Response.json({ code: "unavailable", message: "down" }, { status: 503 });
          }
          this.boxes.delete(box.id);
          return new Response(null, { status: 204 });
        }
        return Response.json({ code: "invalid", message: "no route" }, { status: 400 });
      },
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  template(key: string) {
    return (
      this.templates.get(key) ?? [...this.templates.values()].find((each) => each.name === key)
    );
  }

  templateView(template: { id: string; name?: string; image: string; source: string }) {
    return { ...template, vcpus: 2, memory_mib: 4096, disk_mib: 8192, created_ms: 1 };
  }

  view(box: FakeSandbox) {
    const agent = (box.body.init as { agent: { workspace_id: string; agent_id: string } }).agent;
    return {
      id: box.id,
      image:
        (box.body.image as string | undefined) ??
        (box.body.template ? `template:${box.body.template as string}` : "default"),
      config: {},
      metadata: box.body.metadata,
      agent: { workspace: agent.workspace_id, agent: agent.agent_id },
      host: "h1",
      owner_epoch: 1,
      created_ms: box.createdMs ?? 1,
    };
  }

  /** Put an orphan of this deployment on the control service, created long ago. */
  addOrphan(id: string, enrollmentId: string = crypto.randomUUID()): FakeSandbox {
    const box: FakeSandbox = {
      id,
      createdMs: 1,
      body: {
        metadata: {
          opengeni_gateway: GATEWAY,
          opengeni_workspace_id: WORKSPACE,
          opengeni_sandbox_group_id: GROUP,
          opengeni_enrollment_id: enrollmentId,
        },
        init: { agent: { workspace_id: WORKSPACE, agent_id: enrollmentId } },
      },
    };
    this.boxes.set(id, box);
    return box;
  }

  stop(): void {
    for (const release of this.stalls) release();
    this.stalls.clear();
    this.server.stop(true);
  }
}

/** The gateway as the runtime sees it: an agent is reachable while its host
 * holds its session open (asleep or not); with no session, no responder. */
class FakeAgentPlane implements ComputeAgentPlane {
  readonly transport = new InMemoryOpStreamTransport();
  readonly responder = new MockAgentResponder();
  readonly created: Array<Record<string, unknown>> = [];
  readonly revoked: string[] = [];
  readonly sent: Array<{ subject: string; req: ControlRequest }> = [];
  /** enrollment id -> the instance whose session the gateway holds. */
  readonly sessions = new Map<string, string>();
  /** The agent's Hello advertised `run_as`. */
  runAs = false;
  /** Every exec the agent ran over its op-stream. */
  readonly execs: Array<{ cmd: string; runAs: string }> = [];
  /** Serve control requests through the real NATS control transport (with
   * its replay recovery) over this fake request connection. */
  natsTransport = false;
  /** Every subject a request was sent on over that connection. */
  readonly natsSubjects: string[] = [];
  /** Every request sent over that connection: its op and whether it asked
   * the host not to wake the box. */
  readonly natsRequests: Array<{ op: string | undefined; noWake: boolean; cmd?: string }> = [];
  /** A host can still hold the live subscription while its guest sleeps. */
  browserHost?: "awake" | "asleep" | "gone" | "no-controller";
  /** Instances whose host still takes requests but whose agent is gone: a
   * request there is held and never answered, so it times out. */
  readonly heldInstances = new Set<string>();
  /** Instances whose sandbox sleeps on a host with no room to wake it. The
   * host answers a request that asks to be told at once, "full"; it holds
   * any other until it times out, as a host did before. */
  readonly fullInstances = new Set<string>();
  /** The agent's Hello advertised transactional file writes, and whether
   * they also accept machine-addressed (epoch 0) transactions. */
  transactional = false;
  transactionalMachine = false;
  /** Transactional writes by op id, as the agent's upload engine keeps them. */
  readonly uploads = new Map<string, { epoch: number; path: string; bytes: number[] }>();
  private readonly runners = new Map<string, FakeOpRunner>();

  private runner(agentId: string, instance: string): FakeOpRunner {
    const key = `${agentId}:${instance}`;
    let runner = this.runners.get(key);
    if (!runner) {
      runner = new FakeOpRunner({
        transport: this.transport,
        workspaceId: WORKSPACE,
        agentId,
        connectionInstanceId: instance,
        defaultScript: async (exec) => {
          this.execs.push({ cmd: exec.command.join(" "), runAs: exec.runAs });
          const response = await this.responder.runExec(exec);
          return {
            frames:
              response.stdout.length > 0
                ? [{ channel: "stdout" as const, bytes: response.stdout }]
                : [],
            exit: { exitCode: response.exitCode, timedOut: false },
          };
        },
      });
      this.runners.set(key, runner);
    }
    return runner;
  }

  /** The host opened the agent's session at the gateway. */
  open(agentId: string, instance: string = crypto.randomUUID()): string {
    this.sessions.set(agentId, instance);
    return instance;
  }

  /** The no-responders handler the latest session gave its transport. */
  onNoResponders: ((subject: string) => Promise<boolean>) | undefined;

  controlRpc(options?: { onNoResponders?: (subject: string) => Promise<boolean> }): ControlRpc {
    this.onNoResponders = options?.onNoResponders;
    const fake = this.fakeControlRpc();
    if (!this.natsTransport) return fake;
    const connection: NatsRequestConnection = {
      supportsHeaders: true,
      request: async (subject, payload, opts) => {
        this.natsSubjects.push(subject);
        const sent = ControlRequest.decode(payload).op;
        const started = sent?.$case === "opStart" ? sent.opStart.op : undefined;
        this.natsRequests.push({
          op: sent?.$case,
          noWake: opts.headers?.[NO_WAKE_HEADER] === "1",
          ...(started?.$case === "exec" ? { cmd: started.exec.command.join(" ") } : {}),
        });
        const base = subject.split(".replay.")[0]!;
        if (this.browserHost === "gone") {
          throw Object.assign(new Error("503 no responders"), { code: "503" });
        }
        if (this.browserHost === "asleep" && opts.headers?.[NO_WAKE_HEADER] === "1") {
          return {
            data: new Uint8Array(0),
            headers: { get: (name: string) => (name === AGENT_UNANSWERED_HEADER ? "asleep" : "") },
          };
        }
        const full = this.fullInstances.has(base.split(".")[4] ?? "");
        if (full && opts.headers?.[ANSWER_IF_FULL_HEADER] === "1") {
          return {
            data: new Uint8Array(0),
            headers: { get: (name: string) => (name === AGENT_UNANSWERED_HEADER ? "full" : "") },
          };
        }
        if (full || this.heldInstances.has(base.split(".")[4] ?? "")) {
          await Bun.sleep(opts.timeout);
          throw Object.assign(new Error("TIMEOUT"), { code: "TIMEOUT" });
        }
        if (this.sessions.get(base.split(".")[2] ?? "") !== base.split(".")[4]) {
          throw Object.assign(new Error("503 no responders"), { code: "503" });
        }
        const request = ControlRequest.decode(payload);
        if (this.browserHost && request.op?.$case === "browserControlHttp") {
          const body = new TextEncoder().encode(
            JSON.stringify({ protocolVersion: 1, ok: true, data: { held: true } }),
          );
          const reply = ControlResponse.create({ requestId: request.requestId });
          if (this.browserHost === "no-controller") {
            reply.error = {
              code: ErrorCode.ERROR_CODE_NOT_FOUND,
              message: "absent",
              retryable: false,
              detail: {},
            };
          } else {
            reply.result = {
              $case: "browserControlHttp",
              browserControlHttp: {
                status: 200,
                headers: [],
                body,
                totalBytes: String(body.length),
                spoolId: "",
              },
            };
          }
          return { data: ControlResponse.encode(reply).finish() };
        }
        const answer = await fake.request(base, request, { timeoutMs: opts.timeout });
        // A replay v2 agent issues single-use delivery tokens to a batch ping.
        if (
          request.op?.$case === "ping" &&
          request.op.ping.controlReplayWindowMs !== "0" &&
          answer.result?.$case === "ping"
        ) {
          answer.result.ping.controlReplayTokens = Array.from({ length: 64 }, () =>
            crypto.randomUUID(),
          );
        }
        return {
          data: ControlResponse.encode(answer).finish(),
          headers: { get: (name: string) => (name === "Opengeni-Control-Replay" ? "2" : "") },
        };
      },
    };
    return new NatsControlRpc(
      async () => connection,
      options?.onNoResponders ? { onNoResponders: options.onNoResponders } : {},
    );
  }

  private fakeControlRpc(): ControlRpc {
    return {
      request: async (subject, req, opts) => {
        this.sent.push({ subject, req });
        const agentId = subject.split(".")[2] ?? "";
        const instance = subject.split(".")[4] ?? "";
        if (this.sessions.get(agentId) !== instance) {
          return offlineControlResponse(req.requestId, true);
        }
        const upload = await this.uploadStep(req);
        if (upload) return upload;
        const answer = await this.responder.request(subject, req, opts);
        if (answer.error?.code === ErrorCode.ERROR_CODE_UNSUPPORTED) {
          return await this.runner(agentId, instance).request(subject, req, opts);
        }
        return answer;
      },
    };
  }

  opStreamTransport() {
    return this.transport;
  }

  /** The agent's transactional write engine: a begin, chunks and queries
   * must all repeat the begin's epoch exactly; epoch 0 (machine-addressed)
   * only on an agent that advertises it. */
  private async uploadStep(req: ControlRequest): Promise<ControlResponse | null> {
    const op = req.op;
    if (op?.$case === "opStart" && op.opStart.op?.$case === "fsWrite") {
      if (req.epoch === 0 && !this.transactionalMachine) {
        return fenced(req.requestId, "transaction requires a nonzero session epoch");
      }
      this.uploads.set(req.requestId, {
        epoch: req.epoch,
        path: op.opStart.op.fsWrite.path,
        bytes: [],
      });
      return {
        requestId: req.requestId,
        error: undefined,
        result: {
          $case: "opStart",
          opStart: { accepted: true, status: this.uploadStatus(req.requestId) },
        },
      };
    }
    const opId =
      op?.$case === "writeChunk"
        ? op.writeChunk.opId
        : op?.$case === "opQuery" && this.uploads.has(op.opQuery.opId)
          ? op.opQuery.opId
          : null;
    if (opId === null || !op) return null;
    const upload = this.uploads.get(opId);
    if (!upload || upload.epoch !== req.epoch) return fenced(req.requestId, "epoch changed");
    if (op.$case === "writeChunk") {
      upload.bytes.push(...op.writeChunk.bytes);
      if (op.writeChunk.last) {
        await this.responder.request(
          "",
          ControlRequest.fromPartial({
            requestId: crypto.randomUUID(),
            epoch: req.epoch,
            op: {
              $case: "fsWrite",
              fsWrite: { path: upload.path, content: Uint8Array.from(upload.bytes) },
            },
          }),
        );
      }
      return {
        requestId: req.requestId,
        error: undefined,
        result: { $case: "writeChunk", writeChunk: { seq: op.writeChunk.seq } },
      };
    }
    return {
      requestId: req.requestId,
      error: undefined,
      result: { $case: "opStatus", opStatus: this.uploadStatus(opId) },
    };
  }

  private uploadStatus(opId: string): OpStatus {
    const bytes = Uint8Array.from(this.uploads.get(opId)?.bytes ?? []);
    return {
      opId,
      state: OpState.OP_STATE_COMPLETE,
      nextSeq: "0",
      exit: {
        exitCode: 0,
        timedOut: false,
        cancelled: false,
        durationMs: "0",
        digests: { content: fileContentDigest(bytes) },
        totals: { content: String(bytes.byteLength) },
        failureCode: "",
        failureDetail: {},
        backgroundChildrenStopped: false,
      },
      lostReason: OpLostReason.OP_LOST_REASON_UNSPECIFIED,
      writeOffset: String(bytes.byteLength),
    };
  }

  async resolveConnection(input: {
    workspaceId: string;
    enrollmentId: string;
  }): Promise<ComputeAgentConnection | null> {
    const instance = this.sessions.get(input.enrollmentId);
    if (!instance) return null;
    return {
      workspaceId: input.workspaceId,
      connectionInstanceId: instance,
      workspaceRoot: "/workspace",
      opStream: true,
      transactionalFsWriteSupported: this.transactional,
      transactionalFsWriteMachineSupported: this.transactionalMachine,
      browserControlHttpSupported: this.browserHost !== undefined,
      runAsSupported: this.runAs,
    };
  }

  async createEnrollment(input: Record<string, unknown>): Promise<void> {
    this.created.push(input);
    this.createdAtMs.set(input.enrollmentId as string, Date.now());
  }

  async revokeEnrollment(input: { workspaceId: string; enrollmentId: string }): Promise<void> {
    this.revoked.push(input.enrollmentId);
    this.sessions.delete(input.enrollmentId);
  }

  /** Connection records ended after a restart, as `enrollment:instance`. */
  readonly released: string[] = [];

  async releaseConnection(input: {
    enrollmentId: string;
    connectionInstanceId: string;
  }): Promise<void> {
    this.released.push(`${input.enrollmentId}:${input.connectionInstanceId}`);
    if (this.sessions.get(input.enrollmentId) === input.connectionInstanceId) {
      this.sessions.delete(input.enrollmentId);
    }
  }

  /** enrollment id -> when it was created (tests may backdate it). */
  readonly createdAtMs = new Map<string, number>();

  /** Active enrollments (each one may still have a sandbox). */
  active(): string[] {
    return [...this.createdAtMs.keys()].filter((id) => !this.revoked.includes(id));
  }
}

const controls: FakeControlService[] = [];
afterEach(() => {
  for (const control of controls.splice(0)) control.stop();
});

function fenced(requestId: string, message: string): ControlResponse {
  return {
    requestId,
    error: { code: ErrorCode.ERROR_CODE_FENCED, message, retryable: false, detail: {} },
    result: undefined,
  };
}

function agentIdOf(box: FakeSandbox): string {
  return (box.body.init as { agent: { agent_id: string } }).agent.agent_id;
}

function setup(
  options: {
    connectOnCreate?: boolean;
    readyTimeoutMs?: number;
    desktop?: boolean;
    controlTimeoutMs?: number;
    execTimeoutMs?: number;
    startUnansweredMs?: number;
    unresponsiveRecoveryMs?: number;
    diskMib?: number;
    template?: string;
    /** Create at this shape, falling back to `standardShape` (the large size). */
    shape?: ComputeCreateShape;
    standardShape?: ComputeCreateShape;
  } = {},
) {
  const control = new FakeControlService();
  controls.push(control);
  const plane = new FakeAgentPlane();
  // The guest started the agent and its host opened the agent's session.
  control.onCreate = (box) => {
    if (options.connectOnCreate !== false) plane.open(agentIdOf(box));
  };
  const client = new ComputeSandboxClient({
    control: new ComputeControlClient({
      baseUrl: control.url,
      apiKey: "control-key",
      sleep: async () => {},
    }),
    plane: () => plane,
    relay: RELAY,
    gateway: GATEWAY,
    image: "registry.test/compute:1",
    desktop: options.desktop ?? false,
    ...(options.shape ?? { vcpus: 2, memoryMib: 4096 }),
    ...(options.standardShape ? { standardShape: options.standardShape } : {}),
    ...(options.diskMib !== undefined ? { diskMib: options.diskMib } : {}),
    ...(options.template !== undefined ? { template: options.template } : {}),
    readyTimeoutMs: options.readyTimeoutMs ?? 2_000,
    ...(options.controlTimeoutMs !== undefined
      ? { controlTimeoutMs: options.controlTimeoutMs }
      : {}),
    ...(options.execTimeoutMs !== undefined ? { execTimeoutMs: options.execTimeoutMs } : {}),
    ...(options.startUnansweredMs !== undefined
      ? { startUnansweredMs: options.startUnansweredMs }
      : {}),
    ...(options.unresponsiveRecoveryMs !== undefined
      ? { unresponsiveRecoveryMs: options.unresponsiveRecoveryMs }
      : {}),
    environment: { FOO: "bar" },
  });
  return { control, plane, client };
}

const identity = { accountId: ACCOUNT, workspaceId: WORKSPACE, sandboxGroupId: GROUP };

describe("compute sandbox client", () => {
  test("create asks for the configured disk length, and for none when unset", async () => {
    const sized = setup({ diskMib: 32_768 });
    await sized.client.create(undefined, { opengeniCreateIdentity: identity });
    const sizedBody = sized.control.requests.find(
      (r) => r.method === "POST" && r.path === "/v1/sandboxes",
    )!.body as Record<string, unknown>;
    expect(sizedBody.disk_mib).toBe(32_768);

    const plain = setup();
    await plain.client.create(undefined, { opengeniCreateIdentity: identity });
    const plainBody = plain.control.requests.find(
      (r) => r.method === "POST" && r.path === "/v1/sandboxes",
    )!.body as Record<string, unknown>;
    expect("disk_mib" in plainBody).toBe(false);
  });

  test("create boots a verified environment template instead of the image", async () => {
    const { control, client } = setup({ template: "tpl-env" });
    control.templates.set("tpl-env", { id: "tpl-env", image: "captured-env", source: "sbx-0" });
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    const creates = control.requests.filter(
      (r) => r.method === "POST" && r.path === "/v1/sandboxes",
    );
    expect(creates).toHaveLength(1);
    const body = creates[0]!.body as Record<string, unknown>;
    expect(body.template).toBe("tpl-env");
    // A create names an image or a template, never both.
    expect("image" in body).toBe(false);
    expect(session.state.image).toBe("template:tpl-env");
  });

  test("a template deleted since it was chosen boots the plain image on a fresh enrollment", async () => {
    const { control, plane, client } = setup({ template: "tpl-deleted" });
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    const creates = control.requests.filter(
      (r) => r.method === "POST" && r.path === "/v1/sandboxes",
    );
    expect(creates).toHaveLength(2);
    const [first, second] = creates.map((r) => r.body as Record<string, any>);
    expect(first!.template).toBe("tpl-deleted");
    expect(second!.image).toBe("registry.test/compute:1");
    expect("template" in second!).toBe(false);
    // The sandbox runs on a fresh enrollment; the refused create's one is left
    // to the stale-enrollment sweep, as for any refused create.
    expect(first!.request_id).not.toBe(second!.request_id);
    expect(plane.created.map((each) => each.enrollmentId)).toEqual([
      first!.request_id,
      second!.request_id,
    ]);
    expect(session.state.enrollmentId).toBe(second!.request_id);
    expect(control.boxes.size).toBe(1);
  });

  test("other create failures are not retried without the template", async () => {
    const { control, client } = setup({ template: "tpl-env" });
    control.templates.set("tpl-env", { id: "tpl-env", image: "captured-env", source: "sbx-0" });
    control.refuseCreate = "memory_mib is more than a host has";
    await expect(
      client.create(undefined, { opengeniCreateIdentity: identity }),
    ).rejects.toBeInstanceOf(ComputeControlError);
    const creates = control.requests.filter(
      (r) => r.method === "POST" && r.path === "/v1/sandboxes",
    );
    expect(creates).toHaveLength(1);
  });

  describe("the large size", () => {
    const large = { vcpus: 8, memoryMib: 16_384, memoryRequestMib: 8192, diskMib: 65_536 };
    const standard = { vcpus: 4, memoryMib: 8192, memoryRequestMib: 4096 };
    const createBodies = (control: FakeControlService) =>
      control.requests
        .filter((r) => r.method === "POST" && r.path === "/v1/sandboxes")
        .map((r) => r.body as Record<string, unknown>);

    test("a large create asks for the large shape and records the box as large", async () => {
      const { control, client } = setup({ shape: large, standardShape: standard });
      const session = await client.create(undefined, { opengeniCreateIdentity: identity });
      expect(createBodies(control)).toEqual([
        expect.objectContaining({
          vcpus: 8,
          memory_mib: 16_384,
          memory_request_mib: 8192,
          disk_mib: 65_536,
        }),
      ]);
      expect(session.state.sandboxSize).toBe("large");
      expect(computeSandboxSizeOf(session.state)).toBe("large");
      // The box records the shape it was made at, which its warm time is priced from.
      expect(session.state.sandboxShape).toEqual({ vcpus: 8, memoryMib: 16_384 });
      // The size and shape survive the lease envelope, so a resumed box keeps them.
      const serialized = await client.serializeSessionState(session.state);
      expect(serialized.sandboxSize).toBe("large");
      expect(serialized.sandboxShape).toEqual({ vcpus: 8, memoryMib: 16_384 });
      const restored = await client.deserializeSessionState(JSON.parse(JSON.stringify(serialized)));
      expect(restored.sandboxSize).toBe("large");
      expect(restored.sandboxShape).toEqual({ vcpus: 8, memoryMib: 16_384 });
      const resumed = await client.resumeExact(restored);
      expect(computeSandboxSizeOf(resumed.state)).toBe("large");
    });

    test("a large create no host has room for falls back to the standard shape", async () => {
      const { control, plane, client } = setup({ shape: large, standardShape: standard });
      control.maxPlaceableMemoryMib = 8192;
      const session = await client.create(undefined, { opengeniCreateIdentity: identity });
      const bodies = createBodies(control);
      const largeAttempts = bodies.filter((body) => body.memory_mib === 16_384);
      const standardAttempts = bodies.filter((body) => body.memory_mib === 8192);
      expect(largeAttempts.length).toBeGreaterThanOrEqual(1);
      expect(standardAttempts).toHaveLength(1);
      expect(standardAttempts[0]).toMatchObject({ vcpus: 4, memory_request_mib: 4096 });
      expect("disk_mib" in standardAttempts[0]!).toBe(false);
      // The fallback is a new request on a new enrollment: a request id is
      // never reused with another body.
      expect(standardAttempts[0]!.request_id).not.toBe(largeAttempts[0]!.request_id);
      expect(session.state.enrollmentId).toBe(standardAttempts[0]!.request_id);
      expect(plane.created).toHaveLength(2);
      expect(session.state.sandboxSize).toBeUndefined();
      expect(session.state.sandboxShape).toBeUndefined();
      expect(computeSandboxSizeOf(session.state)).toBe("standard");
      const serialized = await client.serializeSessionState(session.state);
      expect("sandboxSize" in serialized).toBe(false);
      expect(control.boxes.size).toBe(1);
    });

    test("the provider falls back to the standard shape with a longer large disk", () => {
      const settings = testSettings({
        sandboxBackend: "compute",
        computeApiUrl: "http://compute.test:8080",
        computeApiKey: "k",
        computeVcpus: 4,
        computeMemoryMib: 8192,
        computeDiskMib: 20_480,
        computeLargeVcpus: 8,
        computeLargeMemoryMib: 16_384,
        computeLargeDiskMib: 40_960,
        sandboxSize: "large",
      });
      const built = computeProvider.build({ settings, environment: {} } as never) as unknown as {
        options: { vcpus: number; diskMib?: number; standardShape?: Record<string, unknown> };
      };
      expect(built.options).toMatchObject({ vcpus: 8, diskMib: 40_960 });
      expect(built.options.standardShape).toMatchObject({
        vcpus: 4,
        memoryMib: 8192,
        diskMib: 40_960,
      });
      // A standard box has no fallback, and keeps the standard disk.
      const plain = computeProvider.build({
        settings: { ...settings, sandboxSize: "standard" },
        environment: {},
      } as never) as unknown as { options: { diskMib?: number; standardShape?: unknown } };
      expect(plain.options.diskMib).toBe(20_480);
      expect(plain.options.standardShape).toBeUndefined();
    });

    test("a large shape the control service refuses falls back to the standard shape", async () => {
      const { control, client } = setup({ shape: large, standardShape: standard });
      control.refuseCreate = "memory_mib is more than a host has";
      const session = await client.create(undefined, { opengeniCreateIdentity: identity });
      expect(createBodies(control).map((body) => body.memory_mib)).toEqual([16_384, 8192]);
      expect(computeSandboxSizeOf(session.state)).toBe("standard");
    });

    test("a standard create never retries at another shape", async () => {
      const { control, client } = setup({ shape: standard });
      control.refuseCreate = "memory_mib is more than a host has";
      await expect(
        client.create(undefined, { opengeniCreateIdentity: identity }),
      ).rejects.toBeInstanceOf(ComputeControlError);
      expect(createBodies(control)).toHaveLength(1);
    });

    test("only a large compute box is billed as large", () => {
      const settings = testSettings({
        computeVcpus: 4,
        computeMemoryMib: 8192,
        computeLargeVcpus: 8,
        computeLargeMemoryMib: 16_384,
      });
      expect(
        establishedSandboxSizeBilling(settings, {
          backendId: "compute",
          sessionState: { sandboxSize: "large" },
          session: {},
        }),
      ).toEqual({ size: "large", warmRateFactor: 2 });
      // Priced from the box's recorded shape: switching the large size off, or
      // changing it, while a large box runs keeps that box's factor.
      const off = testSettings({ computeVcpus: 4, computeMemoryMib: 8192 });
      const recorded = {
        backendId: "compute",
        sessionState: { sandboxSize: "large", sandboxShape: { vcpus: 8, memoryMib: 16_384 } },
        session: {},
      } as const;
      expect(establishedSandboxSizeBilling(off, recorded)).toEqual({
        size: "large",
        warmRateFactor: 2,
      });
      expect(
        establishedSandboxSizeBilling(
          { ...settings, computeLargeVcpus: 16, computeLargeMemoryMib: 32_768 },
          recorded,
        ),
      ).toEqual({ size: "large", warmRateFactor: 2 });
      expect(
        establishedSandboxSizeBilling(settings, {
          backendId: "compute",
          sessionState: {},
          session: { state: {} },
        }),
      ).toEqual({ size: "standard", warmRateFactor: 1 });
      expect(
        establishedSandboxSizeBilling(settings, {
          backendId: "modal",
          sessionState: { sandboxSize: "large" },
          session: {},
        }),
      ).toEqual({ size: "standard", warmRateFactor: 1 });
    });
  });

  test("create makes the enrollment, names the agent in the init and waits for it", async () => {
    const { control, plane, client } = setup({ desktop: true });
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    expect(session).toBeInstanceOf(ComputeSandboxSession);
    expect(session.backendId).toBe("compute");
    expect(session.state.instanceId).toBe(session.state.sandboxId);
    expect(session.state.agentId).toBe(session.state.enrollmentId);
    expect(plane.created).toEqual([
      {
        accountId: ACCOUNT,
        workspaceId: WORKSPACE,
        enrollmentId: session.state.enrollmentId,
        sandboxGroupId: GROUP,
        hasDisplay: true,
        workspaceRoot: "/workspace",
      },
    ]);

    const create = control.requests.find((r) => r.method === "POST" && r.path === "/v1/sandboxes");
    const body = create!.body as Record<string, any>;
    expect(create!.apiKey).toBe("control-key");
    expect(body).toEqual({
      request_id: session.state.requestId,
      image: "registry.test/compute:1",
      vcpus: 2,
      memory_mib: 4096,
      metadata: {
        opengeni_gateway: GATEWAY,
        opengeni_workspace_id: WORKSPACE,
        opengeni_sandbox_group_id: GROUP,
        opengeni_enrollment_id: session.state.enrollmentId,
      },
      init: {
        env_vars: { FOO: "bar" },
        default_user: "root",
        default_workdir: "/workspace",
        // No secret: the agent is reached through its host's link.
        agent: {
          workspace_id: WORKSPACE,
          agent_id: session.state.enrollmentId,
          workspace_root: "/workspace",
          desktop: true,
        },
      },
    });
    // The agent answered a probe before create returned, with no wake.
    expect(plane.sent.some((s) => s.req.op?.$case === "ping")).toBe(true);
    expect(control.wakes).toBe(0);

    await session.writeFile({ path: "/workspace/a.txt", content: "hello" });
    expect(new TextDecoder().decode(await session.readFile({ path: "/workspace/a.txt" }))).toBe(
      "hello",
    );
  });

  test("exec_command on a compute box honours maxOutputTokens", async () => {
    const { client } = setup();
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    const cmd = `printf '%s' ${"word ".repeat(3000)}`;
    const bounded = await session.execCommand({ cmd, maxOutputTokens: 50 });
    expect(bounded).toContain("Process exited with code 0\nOriginal token count: ");
    const output = bounded.slice(bounded.indexOf("\nOutput:\n") + "\nOutput:\n".length);
    expect(new TextEncoder().encode(output).byteLength).toBeLessThanOrEqual(50 * 4);
    expect(output).toContain("tokens truncated");
    expect(await session.execCommand({ cmd })).not.toContain("Original token count");
  });

  test("create retries an uncertain control service answer with the same request id and body", async () => {
    const { control, client } = setup();
    control.failCreates = [503, 504];
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    const creates = control.requests.filter(
      (r) => r.method === "POST" && r.path === "/v1/sandboxes",
    );
    expect(creates).toHaveLength(3);
    expect(new Set(creates.map((r) => JSON.stringify(r.body))).size).toBe(1);
    expect((creates[0]!.body as { request_id: string }).request_id).toBe(session.state.requestId);
    expect(control.boxes.size).toBe(1);
  });

  test("create without a lease identity fails before calling the control service", async () => {
    const { control, plane, client } = setup();
    await expect(client.create(undefined, {})).rejects.toBeInstanceOf(SandboxConfigError);
    expect(control.requests).toHaveLength(0);
    expect(plane.created).toHaveLength(0);
  });

  test("a sandbox whose agent never connects is deleted and its enrollment revoked", async () => {
    const { control, plane, client } = setup({ connectOnCreate: false, readyTimeoutMs: 300 });
    await expect(
      client.create(undefined, { opengeniCreateIdentity: identity }),
    ).rejects.toMatchObject({ code: expect.anything() });
    expect(control.boxes.size).toBe(0);
    expect(control.requests.some((r) => r.method === "DELETE")).toBe(true);
    expect(plane.revoked).toEqual([plane.created[0]!.enrollmentId as string]);
  });

  test("a create whose answer never arrives finds its sandbox by request id and deletes it", async () => {
    const { control, plane, client } = setup();
    control.loseCreateAnswers = true;
    await expect(
      client.create(undefined, { opengeniCreateIdentity: identity }),
    ).rejects.toBeInstanceOf(ComputeControlError);
    expect(
      control.requests.some((r) => r.method === "GET" && r.path.startsWith("/v1/requests/")),
    ).toBe(true);
    expect(control.boxes.size).toBe(0);
    expect(plane.revoked).toEqual([plane.created[0]!.enrollmentId as string]);
  });

  test("the create's request id is its enrollment id", async () => {
    const { client } = setup();
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    expect(session.state.requestId).toBe(session.state.enrollmentId);
  });

  test("a lost create whose cleanup fails is left to the orphan sweep, which removes it", async () => {
    const { control, plane, client } = setup();
    control.loseCreateAnswers = true;
    control.failCleanup = true;
    await expect(
      client.create(undefined, { opengeniCreateIdentity: identity }),
    ).rejects.toBeInstanceOf(ComputeControlError);
    // The control service holds a sandbox nothing names, and its enrollment is active.
    const orphan = plane.created[0]!.enrollmentId as string;
    expect(control.boxes.size).toBe(1);
    expect(plane.active()).toEqual([orphan]);
    const [box] = control.boxes.values();
    expect(box!.body.metadata).toEqual({
      opengeni_gateway: GATEWAY,
      opengeni_workspace_id: WORKSPACE,
      opengeni_sandbox_group_id: GROUP,
      opengeni_enrollment_id: orphan,
    });

    control.loseCreateAnswers = false;
    control.failCleanup = false;
    const sweep = (nowMs: number) =>
      sweepComputeOrphans({
        control: new ComputeControlClient({ baseUrl: control.url, apiKey: "control-key" }),
        gateway: GATEWAY,
        named: async () => false,
        revokeEnrollment: (input) => plane.revokeEnrollment(input),
        nowMs,
      });
    // Too young: its create may still be committing.
    expect((await sweep(Date.now())).deleted).toEqual([]);
    expect(control.boxes.size).toBe(1);
    const swept = await sweep(Date.now() + 11 * 60_000);
    expect(swept.deleted).toEqual([
      {
        sandboxId: box!.id,
        workspaceId: WORKSPACE,
        sandboxGroupId: GROUP,
        enrollmentId: orphan,
      },
    ]);
    expect(control.boxes.size).toBe(0);
    expect(plane.revoked).toEqual([orphan]);
  });

  test("the orphan sweep keeps named sandboxes and never touches another deployment's", async () => {
    const { control, plane, client } = setup();
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    const other = crypto.randomUUID();
    control.boxes.set("sbx-other", {
      id: "sbx-other",
      body: {
        metadata: {
          opengeni_gateway: "wss://another-deployment.test/v1/compute/agent-link",
          opengeni_workspace_id: WORKSPACE,
          opengeni_sandbox_group_id: GROUP,
          opengeni_enrollment_id: other,
        },
        init: { agent: { workspace_id: WORKSPACE, agent_id: other } },
      },
    });
    const asked: string[] = [];
    setSelfhostedApplyDiff(applyDiff);
    const sentBefore = plane.sent.length;
    const result = await sweepComputeOrphans({
      control: new ComputeControlClient({ baseUrl: control.url, apiKey: "control-key" }),
      gateway: GATEWAY,
      named: async (sandbox) => {
        asked.push(sandbox.sandboxId);
        return sandbox.enrollmentId === session.state.enrollmentId;
      },
      revokeEnrollment: (input) => plane.revokeEnrollment(input),
      nowMs: Date.now() + 11 * 60_000,
    });
    expect(asked).toEqual([session.state.sandboxId]);
    expect(result).toEqual({ examined: 1, deleted: [], ended: [], failed: 0 });
    expect([...control.boxes.keys()].sort()).toEqual(["sbx-other", session.state.sandboxId].sort());
    // The sweep never messages an agent.
    expect(plane.sent).toHaveLength(sentBefore);
  });

  test("a named sandbox nothing uses has its group's end asked for; the sweep deletes nothing", async () => {
    const { control, plane, client } = setup();
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    control.addOrphan("sbx-orphan", crypto.randomUUID());
    const asked: string[] = [];
    const result = await sweepComputeOrphans({
      control: new ComputeControlClient({ baseUrl: control.url, apiKey: "control-key" }),
      gateway: GATEWAY,
      named: async (sandbox) => sandbox.enrollmentId === session.state.enrollmentId,
      // Only a sandbox the records name is asked about: an orphan is deleted.
      endIfUnused: async (sandbox) => {
        asked.push(sandbox.sandboxId);
        return true;
      },
      revokeEnrollment: (input) => plane.revokeEnrollment(input),
      nowMs: Date.now() + 11 * 60_000,
    });
    expect(asked).toEqual([session.state.sandboxId]);
    expect(result.ended.map((sandbox) => sandbox.sandboxId)).toEqual([session.state.sandboxId]);
    expect(result.deleted.map((sandbox) => sandbox.sandboxId)).toEqual(["sbx-orphan"]);
    // Its lease's drain deletes it; the sweep left the sandbox and its enrollment.
    expect([...control.boxes.keys()]).toEqual([session.state.sandboxId]);
    expect(plane.active()).toEqual([session.state.enrollmentId]);

    // One still in use is asked about and kept.
    const kept = await sweepComputeOrphans({
      control: new ComputeControlClient({ baseUrl: control.url, apiKey: "control-key" }),
      gateway: GATEWAY,
      named: async () => true,
      endIfUnused: async () => false,
      revokeEnrollment: (input) => plane.revokeEnrollment(input),
      nowMs: Date.now() + 11 * 60_000,
    });
    expect(kept).toEqual({ examined: 1, deleted: [], ended: [], failed: 0 });
  });

  test("an orphan whose delete fails is revoked, counted and kept for the next sweep", async () => {
    const { control, plane, client } = setup();
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    control.failCleanup = true;
    const sweep = () =>
      sweepComputeOrphans({
        control: new ComputeControlClient({
          baseUrl: control.url,
          apiKey: "control-key",
          sleep: async () => {},
        }),
        gateway: GATEWAY,
        named: async () => false,
        revokeEnrollment: (input) => plane.revokeEnrollment(input),
        nowMs: Date.now() + 11 * 60_000,
      });
    expect(await sweep()).toMatchObject({ examined: 1, deleted: [], failed: 1 });
    // Revoked first: the sandbox is still listed, so the next sweep owns it.
    expect(plane.revoked).toEqual([session.state.enrollmentId]);
    expect(control.boxes.size).toBe(1);
    // A pass deletes at most its limit; the next pass continues.
    control.failCleanup = false;
    const capped = await sweepComputeOrphans({
      control: new ComputeControlClient({ baseUrl: control.url, apiKey: "control-key" }),
      gateway: GATEWAY,
      named: async () => false,
      revokeEnrollment: (input) => plane.revokeEnrollment(input),
      nowMs: Date.now() + 11 * 60_000,
      maxDeletions: 0,
    });
    expect(capped.deleted).toEqual([]);
    expect(control.boxes.size).toBe(1);
    control.failCleanup = false;
    expect((await sweep()).deleted).toHaveLength(1);
    expect(control.boxes.size).toBe(0);
  });

  test("an orphan whose revoke fails is not deleted, so the next sweep still owns it", async () => {
    const { control } = setup();
    const enrollmentId = crypto.randomUUID();
    control.addOrphan("sbx-orphan", enrollmentId);
    const revoked: string[] = [];
    let revokeFails = true;
    const sweep = () =>
      sweepComputeOrphans({
        control: new ComputeControlClient({ baseUrl: control.url, apiKey: "control-key" }),
        gateway: GATEWAY,
        named: async () => false,
        revokeEnrollment: async (input) => {
          if (revokeFails) throw new Error("database unavailable");
          revoked.push(input.enrollmentId);
        },
      });
    expect(await sweep()).toMatchObject({ examined: 1, deleted: [], failed: 1 });
    expect(control.boxes.has("sbx-orphan")).toBe(true);
    expect(control.requests.some((r) => r.method === "DELETE")).toBe(false);
    revokeFails = false;
    expect((await sweep()).deleted).toHaveLength(1);
    expect(revoked).toEqual([enrollmentId]);
    expect(control.boxes.size).toBe(0);
  });

  test("one stalled delete never holds up the other orphans, and the sweep ends with its signal", async () => {
    const { control } = setup();
    for (const id of ["sbx-a", "sbx-stuck", "sbx-b", "sbx-c"]) control.addOrphan(id);
    control.stallDeletes.add("sbx-stuck");
    const budget = new AbortController();
    const controlClient = new ComputeControlClient({
      baseUrl: control.url,
      apiKey: "control-key",
      requestTimeoutMs: 60_000,
      signal: budget.signal,
    });
    const started = Date.now();
    const answered: string[] = [];
    const sweeping = sweepComputeOrphans({
      control: {
        list: async (filter) => await controlClient.list(filter),
        delete: async (sandboxId) => {
          await controlClient.delete(sandboxId);
          answered.push(sandboxId);
        },
      },
      gateway: GATEWAY,
      named: async () => false,
      revokeEnrollment: async () => {},
      concurrency: 2,
      signal: budget.signal,
    });
    // The healthy siblings are deleted while the stuck delete hangs. Wait for
    // the answers: a box is gone before the sweep has heard that it is.
    for (let i = 0; i < 400 && answered.length < 3; i += 1) await Bun.sleep(10);
    expect([...control.boxes.keys()]).toEqual(["sbx-stuck"]);
    budget.abort();
    const result = await sweeping;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.deleted.map((d) => d.sandboxId).sort()).toEqual(["sbx-a", "sbx-b", "sbx-c"]);
    // The stop abandoned the stuck delete; it is not a failure to defer.
    expect(result.failed).toBe(0);
    // An aborted signal starts nothing new.
    control.stallDeletes.clear();
    const after = await sweepComputeOrphans({
      control: controlClient,
      gateway: GATEWAY,
      named: async () => false,
      revokeEnrollment: async () => {},
      signal: budget.signal,
    });
    expect(after).toEqual({ examined: 0, deleted: [], ended: [], failed: 0 });
    expect(control.boxes.has("sbx-stuck")).toBe(true);
  });

  test("a prefix of failing orphans never starves the healthy ones behind it", async () => {
    const { control } = setup();
    const ids = Array.from({ length: 57 }, (_, i) => `sbx-${String(i).padStart(3, "0")}`);
    for (const id of ids) control.addOrphan(id);
    // With the production limit, 56 failing deletes ahead of one healthy one.
    for (const id of ids.slice(0, 56)) control.failDeletes.add(id);
    const progress = createComputeOrphanSweepProgress();
    const startedAt = Date.now();
    const sweep = (nowMs: number) =>
      sweepComputeOrphans({
        control: new ComputeControlClient({
          baseUrl: control.url,
          apiKey: "control-key",
          maxAttempts: 1,
        }),
        gateway: GATEWAY,
        named: async () => false,
        revokeEnrollment: async () => {},
        nowMs,
        progress,
      });
    const first = await sweep(startedAt);
    expect(first.failed).toBe(COMPUTE_ORPHAN_SWEEP_LIMIT);
    expect(first.deleted).toEqual([]);
    // The next pass (one sweep interval later) reaches the rest.
    const second = await sweep(startedAt + 5 * 60_000);
    expect(second.deleted.map((d) => d.sandboxId)).toEqual(["sbx-056"]);
    expect(second.failed).toBe(6);
    // Failed candidates come back once their retry time has passed.
    control.failDeletes.clear();
    expect((await sweep(startedAt + 5 * 60_000 + 1)).deleted).toEqual([]);
    const later = await sweep(startedAt + 30 * 60_000);
    expect(later.deleted).toHaveLength(COMPUTE_ORPHAN_SWEEP_LIMIT);
    expect(control.boxes.size).toBe(6);
    // Only the six not reached yet still carry their earlier failure.
    expect(progress.failures.size).toBe(6);
  });

  test("each pass resumes after the last orphan the previous one reached", async () => {
    const { control } = setup();
    for (const id of ["sbx-a", "sbx-b", "sbx-c"]) control.addOrphan(id);
    const progress = createComputeOrphanSweepProgress();
    const reached: string[] = [];
    const sweep = () =>
      sweepComputeOrphans({
        control: new ComputeControlClient({ baseUrl: control.url, apiKey: "control-key" }),
        gateway: GATEWAY,
        named: async (orphan) => {
          reached.push(orphan.sandboxId);
          return true;
        },
        revokeEnrollment: async () => {},
        concurrency: 1,
        maxDeletions: 1,
        progress,
      });
    const stop = new AbortController();
    // A pass stopped after its first check leaves the rest to the next one.
    await sweepComputeOrphans({
      control: new ComputeControlClient({ baseUrl: control.url, apiKey: "control-key" }),
      gateway: GATEWAY,
      named: async (orphan) => {
        reached.push(orphan.sandboxId);
        stop.abort();
        return true;
      },
      revokeEnrollment: async () => {},
      concurrency: 1,
      signal: stop.signal,
      progress,
    });
    expect(reached).toEqual(["sbx-a"]);
    await sweep();
    expect(reached).toEqual(["sbx-a", "sbx-b", "sbx-c", "sbx-a"]);
    await sweep();
    expect(reached.slice(4)).toEqual(["sbx-b", "sbx-c", "sbx-a"]);
  });

  test("one batch read per workspace passes over the sandboxes in use; the rest get the exact checks", async () => {
    const { control } = setup();
    const kept = Array.from(
      { length: COMPUTE_ORPHAN_SWEEP_BATCH + 5 },
      (_, i) => `sbx-${String(i).padStart(3, "0")}`,
    );
    for (const id of kept) control.addOrphan(id);
    control.addOrphan("sbx-orphan");
    control.addOrphan("sbx-archived");
    // Not vouched for, yet live again by the time it is checked.
    control.addOrphan("sbx-revived");
    const progress = createComputeOrphanSweepProgress();
    progress.failures.set("sbx-000", { count: 1, retryAtMs: 0 });
    const reads: number[] = [];
    const checked: string[] = [];
    const result = await sweepComputeOrphans({
      control: new ComputeControlClient({ baseUrl: control.url, apiKey: "control-key" }),
      gateway: GATEWAY,
      inUse: async (workspaceId, boxes) => {
        expect(boxes.every((box) => box.workspaceId === workspaceId)).toBe(true);
        reads.push(boxes.length);
        return boxes.map((box) => box.sandboxId).filter((id) => kept.includes(id));
      },
      named: async (box) => {
        checked.push(box.sandboxId);
        return box.sandboxId !== "sbx-orphan";
      },
      endIfUnused: async (box) => box.sandboxId === "sbx-archived",
      revokeEnrollment: async () => {},
      progress,
    });
    expect(reads.sort((a, b) => a - b)).toEqual([8, COMPUTE_ORPHAN_SWEEP_BATCH]);
    expect(checked.sort()).toEqual(["sbx-archived", "sbx-orphan", "sbx-revived"]);
    expect(result.deleted.map((d) => d.sandboxId)).toEqual(["sbx-orphan"]);
    expect(result.ended.map((d) => d.sandboxId)).toEqual(["sbx-archived"]);
    expect(result.failed).toBe(0);
    expect(progress.failures.size).toBe(0);
  });

  test("a failed batch read is no evidence: each of its sandboxes gets the exact checks", async () => {
    const { control } = setup();
    for (const id of ["sbx-a", "sbx-b", "sbx-orphan"]) control.addOrphan(id);
    let reads = 0;
    const checked: string[] = [];
    const sweep = (named: (id: string) => boolean) =>
      sweepComputeOrphans({
        control: new ComputeControlClient({ baseUrl: control.url, apiKey: "control-key" }),
        gateway: GATEWAY,
        inUse: async () => {
          reads += 1;
          throw new Error("database unavailable");
        },
        named: async (box) => {
          checked.push(box.sandboxId);
          return named(box.sandboxId);
        },
        revokeEnrollment: async () => {},
      });
    // The exact check failing too leaves every sandbox alone.
    const down = await sweep(() => {
      throw new Error("database unavailable");
    });
    expect(down).toMatchObject({ deleted: [], ended: [], failed: 3 });
    expect(control.boxes.size).toBe(3);
    const up = await sweep((id) => id !== "sbx-orphan");
    expect(up.deleted.map((d) => d.sandboxId)).toEqual(["sbx-orphan"]);
    expect(up.failed).toBe(0);
    // Read once a pass, never once per sandbox.
    expect(reads).toBe(2);
    expect(checked).toHaveLength(6);
  });

  test("a stopped sweep abandons a batch read that waits and leaves its sandboxes to the next pass", async () => {
    const { control } = setup();
    for (const id of ["sbx-a", "sbx-b", "sbx-c"]) control.addOrphan(id);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    const checked: string[] = [];
    const result = await sweepComputeOrphans({
      control: new ComputeControlClient({ baseUrl: control.url, apiKey: "control-key" }),
      gateway: GATEWAY,
      inUse: () => new Promise<string[]>(() => {}),
      named: async (box) => {
        checked.push(box.sandboxId);
        return false;
      },
      revokeEnrollment: async () => {},
      signal: stop.signal,
    });
    expect(result).toEqual({ examined: 3, deleted: [], ended: [], failed: 0 });
    expect(checked).toEqual([]);
    expect(control.boxes.size).toBe(3);
  });

  test("a sweep stopped as its batch read answers starts no check", async () => {
    // The stop may land in any step between the answer and the check it leads to.
    for (let steps = 0; steps <= 8; steps += 1) {
      const { control } = setup();
      for (const id of ["sbx-a", "sbx-b", "sbx-c"]) control.addOrphan(id);
      const stop = new AbortController();
      let startedAfterStop = 0;
      await sweepComputeOrphans({
        control: new ComputeControlClient({ baseUrl: control.url, apiKey: "control-key" }),
        gateway: GATEWAY,
        inUse: () => {
          const answer = Promise.resolve<string[]>([]);
          void answer.then(async () => {
            for (let step = 0; step < steps; step += 1) await null;
            stop.abort();
          });
          return answer;
        },
        named: async () => {
          if (stop.signal.aborted) startedAfterStop += 1;
          return true;
        },
        revokeEnrollment: async () => {},
        signal: stop.signal,
      });
      expect(startedAfterStop).toBe(0);
    }
  });

  test("a stopped sweep abandons a database check that waits", async () => {
    const { control } = setup();
    control.addOrphan("sbx-waiting");
    const stop = new AbortController();
    const started = Date.now();
    const sweeping = sweepComputeOrphans({
      control: new ComputeControlClient({ baseUrl: control.url, apiKey: "control-key" }),
      gateway: GATEWAY,
      named: () => new Promise<boolean>(() => {}),
      revokeEnrollment: async () => {},
      signal: stop.signal,
    });
    setTimeout(() => stop.abort(), 50);
    expect(await sweeping).toEqual({ examined: 1, deleted: [], ended: [], failed: 0 });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(control.boxes.has("sbx-waiting")).toBe(true);
  });

  test("one stale enrollment stuck on a lock never keeps the others waiting, pass after pass", async () => {
    const listed = ["enr-a", "enr-b", "enr-c"].map((enrollmentId) => ({
      workspaceId: "ws",
      enrollmentId,
    }));
    const progress = createComputeOrphanSweepProgress();
    const attempts: string[] = [];
    // enr-a's workspace stays locked: its revoke fails at its own short
    // deadline. The others revoke at once.
    const reconcile = (nowMs: number, concurrency: number) =>
      reconcileStaleComputeEnrollments({
        list: async () => ({ candidates: listed, more: false }),
        revoke: async (candidate) => {
          attempts.push(candidate.enrollmentId);
          if (candidate.enrollmentId === "enr-a") {
            await new Promise((resolve) => setTimeout(resolve, 20));
            throw new Error("The maintenance deadline passed; the database work was rolled back.");
          }
          return true;
        },
        nowMs,
        concurrency,
        progress,
      });
    const startedAt = Date.now();
    const first = await reconcile(startedAt, 1);
    expect(first.revoked.map((r) => r.enrollmentId)).toEqual(["enr-b", "enr-c"]);
    expect(first.failed).toBe(1);
    // The failed one sits out the next pass instead of using it up.
    attempts.length = 0;
    await reconcile(startedAt + 5 * 60_000, 1);
    expect(attempts).toEqual(["enr-b", "enr-c"]);
    // A revoke that never answers holds one slot only, and the pass still ends
    // with its signal.
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    const started = Date.now();
    const stuck = await reconcileStaleComputeEnrollments({
      list: async () => ({ candidates: listed, more: false }),
      revoke: async (candidate) =>
        candidate.enrollmentId === "enr-a" ? await new Promise<boolean>(() => {}) : true,
      concurrency: 2,
      signal: stop.signal,
    });
    expect(stuck.revoked.map((r) => r.enrollmentId)).toEqual(["enr-b", "enr-c"]);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  test("stale enrollments that keep failing never hide the ones after them", async () => {
    // The inventory, read a page of three at a time in id order: the first
    // three keep failing, and only the next page holds healthy ones.
    const inventory = ["enr-1", "enr-2", "enr-3", "enr-4", "enr-5"].map((enrollmentId) => ({
      workspaceId: "ws",
      enrollmentId,
    }));
    const list = async (after: string | undefined) => {
      const rest = inventory.filter((c) => after === undefined || c.enrollmentId > after);
      return { candidates: rest.slice(0, 3), more: rest.length > 3 };
    };
    const progress = createComputeOrphanSweepProgress();
    const attempts: string[] = [];
    const reconcile = (nowMs: number) =>
      reconcileStaleComputeEnrollments({
        list,
        revoke: async (candidate) => {
          attempts.push(candidate.enrollmentId);
          if (["enr-1", "enr-2", "enr-3"].includes(candidate.enrollmentId)) {
            throw new Error("locked");
          }
          inventory.splice(
            inventory.findIndex((c) => c.enrollmentId === candidate.enrollmentId),
            1,
          );
          return true;
        },
        nowMs,
        progress,
      });
    const startedAt = Date.now();
    const first = await reconcile(startedAt);
    expect(first).toMatchObject({ examined: 3, failed: 3, revoked: [] });
    // Even straight away, before any failure may retry, the next pass reads
    // the page after the failures.
    const second = await reconcile(startedAt + 1);
    expect(second.revoked.map((r) => r.enrollmentId)).toEqual(["enr-4", "enr-5"]);
    // Then it starts again at the beginning, where the failures sit out
    // their retry delay.
    attempts.length = 0;
    const third = await reconcile(startedAt + 2);
    expect(third).toMatchObject({ examined: 3, failed: 0, revoked: [] });
    expect(attempts).toEqual([]);
  });

  test("deleting a sandbox revokes its enrollment only after the control service delete", async () => {
    const { control, plane, client } = setup();
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    control.failCleanup = true;
    await expect(client.delete(session.state)).rejects.toBeInstanceOf(ComputeControlError);
    // Still on record: the drain's retry (or the orphan sweep) finishes it.
    expect(plane.active()).toEqual([session.state.enrollmentId]);
    control.failCleanup = false;
    await client.delete(session.state);
    expect(plane.revoked).toEqual([session.state.enrollmentId]);
    expect(control.boxes.size).toBe(0);
    // A retry after success is still success.
    await client.delete(session.state);
  });

  test("a sleeping sandbox is reached through its open session without a wake from the control service", async () => {
    const { control, client } = setup();
    const created = await client.create(undefined, { opengeniCreateIdentity: identity });
    const state = await client.deserializeSessionState(
      await client.serializeSessionState(created.state),
    );
    // Asleep on the control service: the host keeps its session open and wakes it on
    // the message itself. Resume does nothing but check the sandbox exists.
    const resumed = await client.resumeExact(state);
    await resumed.writeFile({ path: "/workspace/b.txt", content: "x" });
    expect(control.wakes).toBe(0);
  });

  test("a sandbox no host serves is woken through the control service and the request resent", async () => {
    const { control, plane, client } = setup();
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    await session.writeFile({ path: "/workspace/c.txt", content: "c" });
    const instance = plane.sessions.get(session.state.enrollmentId)!;
    // The host was lost: the session is gone but its claim has not lapsed, so
    // the connection still resolves and the request finds no responder.
    plane.sessions.set(session.state.enrollmentId, "lost");
    const lostResolve = plane.resolveConnection.bind(plane);
    plane.resolveConnection = async (input) => {
      const connection = await lostResolve(input);
      return connection ? { ...connection, connectionInstanceId: instance } : null;
    };
    // The wake places and adopts it; the new host reopens the same instance.
    control.onWake = () => plane.open(session.state.enrollmentId, instance);
    setSelfhostedApplyDiff(applyDiff);
    const sentBefore = plane.sent.length;

    const bytes = await session.readFile({ path: "/workspace/c.txt" });
    expect(new TextDecoder().decode(bytes)).toBe("c");
    expect(control.wakes).toBe(1);
    const reads = plane.sent.slice(sentBefore).filter((s) => s.req.op?.$case === "fsRead");
    // The first read reached no responder; the resend carries the same request id.
    expect(reads.length).toBe(2);
    expect(reads[1]!.req.requestId).toBe(reads[0]!.req.requestId);
  });

  test("no responders on the real replay transport wakes the sandbox at once", async () => {
    const { control, plane, client } = setup();
    plane.natsTransport = true;
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    await session.writeFile({ path: "/workspace/e.txt", content: "e" });
    const instance = plane.sessions.get(session.state.enrollmentId)!;
    // The host was lost while the claim has not lapsed: the connection still
    // resolves and every delivery finds no responder until the sandbox wakes.
    plane.sessions.set(session.state.enrollmentId, "lost");
    const lostResolve = plane.resolveConnection.bind(plane);
    plane.resolveConnection = async (input) => {
      const connection = await lostResolve(input);
      return connection ? { ...connection, connectionInstanceId: instance } : null;
    };
    control.onWake = () => plane.open(session.state.enrollmentId, instance);
    const before = plane.natsSubjects.length;
    const started = Date.now();

    const bytes = await session.readFile({ path: "/workspace/e.txt" });
    expect(new TextDecoder().decode(bytes)).toBe("e");
    expect(control.wakes).toBe(1);
    // Woken on the first "no responders", not after the transport's recovery
    // allowance (minutes).
    expect(Date.now() - started).toBeLessThan(3_000);
    // Every attempt was the same delivery: its replay identity was kept.
    const deliveries = plane.natsSubjects.slice(before);
    expect(deliveries.length).toBeGreaterThanOrEqual(2);
    expect(new Set(deliveries).size).toBe(1);
    expect(deliveries[0]).toContain(".replay.");
  });

  test("no responders stops retrying at once when the agent is back on another connection", async () => {
    const { control, plane, client } = setup();
    plane.natsTransport = true;
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    await session.writeFile({ path: "/workspace/f.txt", content: "f" });
    const old = plane.sessions.get(session.state.enrollmentId)!;
    plane.sessions.set(session.state.enrollmentId, "lost");
    const lostResolve = plane.resolveConnection.bind(plane);
    let restarted = false;
    plane.resolveConnection = async (input) => {
      const connection = await lostResolve(input);
      return connection && !restarted ? { ...connection, connectionInstanceId: old } : connection;
    };
    // The wake cold-boots it: the agent restarted with a new instance.
    control.onWake = () => {
      restarted = true;
      plane.open(session.state.enrollmentId);
    };
    const started = Date.now();
    expect(new TextDecoder().decode(await session.readFile({ path: "/workspace/f.txt" }))).toBe(
      "f",
    );
    expect(control.wakes).toBe(1);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  // The live case (staging, 2026-12-04): a host with no memory left refused
  // to wake a sleeping sandbox and said nothing, so its next command waited
  // out its whole start allowance. Asked to be told, the host answers at
  // once, and the control service wakes the sandbox on a host with room.
  for (const moved of ["kept its agent", "restarted its agent"] as const) {
    test(`a command for a sandbox whose host is full runs at once on another host that ${moved}`, async () => {
      const { control, plane, client } = setup();
      plane.natsTransport = true;
      const session = await client.create(undefined, { opengeniCreateIdentity: identity });
      expect((await session.exec({ cmd: "echo hi" })).exitCode).toBe(0);
      const instance = plane.sessions.get(session.state.enrollmentId)!;
      plane.fullInstances.add(instance);
      control.onWake = () => {
        plane.fullInstances.delete(instance);
        if (moved === "restarted its agent") plane.open(session.state.enrollmentId);
      };
      const before = plane.natsRequests.length;
      const startedAt = Date.now();
      const outcome = await Promise.race([
        session.exec({ cmd: "echo moved" }).then(
          (result) => result.exitCode,
          (caught: unknown) => caught,
        ),
        Bun.sleep(10_000).then(() => "still waiting" as const),
      ]);
      expect(outcome).toBe(0);
      expect(Date.now() - startedAt).toBeLessThan(5_000);
      expect(control.wakes).toBe(1);
      expect(plane.natsRequests.slice(before).some((request) => request.op === "opStart")).toBe(
        true,
      );
    }, 30_000);
  }

  // A control service that cannot move boxes (before compute ADR 38) waits
  // for room on the full host and then gives up. The command keeps trying
  // until its own deadline, so a host that frees room by itself still runs
  // it, as before the host said it was full.
  test("a command for a sandbox on a full host still runs when the wake fails and the host makes room itself", async () => {
    const { control, plane, client } = setup();
    plane.natsTransport = true;
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    expect((await session.exec({ cmd: "echo hi" })).exitCode).toBe(0);
    const instance = plane.sessions.get(session.state.enrollmentId)!;
    plane.fullInstances.add(instance);
    control.failWakes = true;
    setTimeout(() => plane.fullInstances.delete(instance), 3_000);
    const outcome = await Promise.race([
      session.exec({ cmd: "echo later" }).then(
        (result) => result.exitCode,
        (caught: unknown) => caught,
      ),
      Bun.sleep(15_000).then(() => "still waiting" as const),
    ]);
    expect(outcome).toBe(0);
    expect(control.wakes).toBeGreaterThanOrEqual(1);
  }, 30_000);

  test("browser holds only reach an already running controller; real requests can still wake it", async () => {
    const { control, plane, client } = setup();
    plane.natsTransport = true;
    const created = await client.create(undefined, { opengeniCreateIdentity: identity });
    const session = await client.resume(created.state);
    const browser = new BrowserControlClient(session, {
      adminToken: "a".repeat(48),
      nativeAuthority: { scopeId: GROUP, scopeGeneration: session.sandboxId },
    });
    const ref = { browserSessionId: crypto.randomUUID(), controllerGeneration: "controller-1" };
    const renew = () => browser.holdForWait(ref, new Date(Date.now() + 300_000));
    const wakes = control.wakes;
    for (const state of ["asleep", "awake", "gone", "no-controller"] as const) {
      plane.browserHost = state;
      plane.natsRequests.length = 0;
      expect(await renew()).toBe(state === "awake");
      expect(plane.natsRequests).toEqual([{ op: "browserControlHttp", noWake: true }]);
      expect(control.wakes).toBe(wakes);
    }

    // A live connection without native HTTP must not take the exec fallback.
    delete plane.browserHost;
    plane.natsRequests.length = 0;
    expect(await renew()).toBe(false);
    expect(plane.natsRequests).toEqual([]);
    expect(plane.execs).toEqual([]);

    plane.browserHost = "awake";
    plane.natsRequests.length = 0;
    plane.sessions.delete(session.state.enrollmentId);
    control.onWake = () => plane.open(session.state.enrollmentId);
    expect(await renew()).toBe(false);
    expect(plane.natsRequests).toEqual([]);
    expect(control.wakes).toBe(wakes);
    await browser.requestForSession({
      method: "GET",
      path: "/v1/browser-sessions",
      token: "c".repeat(48),
    });
    expect(control.wakes).toBe(wakes + 1);
    expect(plane.natsRequests.at(-1)).toEqual({ op: "browserControlHttp", noWake: false });
  });

  test("a sandbox with no open session is woken before the operation is sent", async () => {
    const { control, plane, client } = setup();
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    plane.sessions.delete(session.state.enrollmentId);
    // Adopted elsewhere after the wake: the agent restarted with a new instance.
    control.onWake = () => plane.open(session.state.enrollmentId);
    await session.writeFile({ path: "/workspace/d.txt", content: "d" });
    expect(control.wakes).toBe(1);
    expect(new TextDecoder().decode(await session.readFile({ path: "/workspace/d.txt" }))).toBe(
      "d",
    );
  });

  test("parallel starts wait for one remote disk fetch past agent readiness, then run once", async () => {
    const { control, plane, client } = setup({ readyTimeoutMs: 200, execTimeoutMs: 0 });
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    const agent = session.state.enrollmentId;
    plane.sessions.delete(agent);
    const release = Promise.withResolvers<void>();
    control.onWake = async () => {
      await release.promise;
      plane.open(agent);
    };
    let checks = 0;
    control.onState = () => {
      checks++;
      if (checks === 1) void session.cancelExecCommand("call_cancelled:0");
      if (checks === 2) release.resolve();
      return Response.json({ host: "h1", level: "remote", step: "fetch", generation: 1 });
    };
    try {
      const cancelled = runWithToolCallCorrelation("call_cancelled", () =>
        session.exec({ cmd: "echo cancelled" }),
      ).catch((error: unknown) => error);
      const results = await Promise.all([
        session.exec({ cmd: "echo first" }),
        session.exec({ cmd: "echo second" }),
      ]);
      expect(results.map((result) => result.exitCode)).toEqual([0, 0]);
      expect(await cancelled).toMatchObject({ detail: { cancelled: "true" } });
      expect(plane.execs.map(({ cmd }) => cmd).sort()).toEqual(["echo first", "echo second"]);
      expect(control.wakes).toBe(1);
      expect(checks).toBe(2);
      expect(control.restarts).toBe(0);
    } finally {
      release.resolve();
    }
  });

  test("a remote box waiting for room or an unavailable status does not extend admission", async () => {
    const { control, plane, client } = setup();
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    plane.sessions.delete(session.state.enrollmentId);
    control.failWakes = true;
    for (const response of [
      Response.json({ host: "h1", level: "remote", step: null }),
      Response.json({ code: "unavailable", message: "no status" }, { status: 503 }),
    ]) {
      let checks = 0;
      control.onState = () => {
        checks++;
        return response;
      };
      await expect(session.gate.admit()).rejects.toMatchObject({ kind: "unavailable" });
      expect(checks).toBe(1);
    }
    expect(plane.execs).toEqual([]);
  });

  test("a fetch can outlast all wake replies but never renews its own ceiling", async () => {
    let clock = 0;
    const checks: number[] = [];
    const gate = new ComputeWakeGate({
      control: {
        wake: async () => {
          throw new ComputeControlError({
            kind: "unavailable",
            status: 503,
            message: "not reached",
          });
        },
        fetchingDisk: async () => {
          checks.push(clock);
          return true;
        },
      },
      sandboxId: "box",
      enrollmentId: "agent",
      resolveConnection: async () => null,
      probe: async () => false,
      readyTimeoutMs: 120_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        if (clock > 540_000) throw new Error("fetch wait exceeded");
      },
    });
    await expect(gate.admit()).rejects.toMatchObject({
      agentOffline: true,
      detail: { compute_wake_timeout_seconds: "540" },
    });
    expect(checks).toEqual([0, 120_000, 240_000, 360_000, 480_000]);
    expect(clock).toBe(540_000);
  });

  test("commands run over the agent's op-stream", async () => {
    const { client } = setup();
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    const result = await session.exec({ cmd: "echo hi" });
    expect(result.exitCode).toBe(0);
  });

  test("a manifest applied as another user carries runAs when the agent supports it", async () => {
    const { plane, client } = setup();
    plane.runAs = true;
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    await session.materializeEntry({
      path: "project",
      entry: { type: "dir", permissions: "drwxr-x---" } as never,
      runAs: "builder",
    });
    await session.writeFile({ path: "/workspace/project/a.txt", content: "x", runAs: "builder" });
    expect(plane.execs.filter((e) => e.runAs === "builder").map((e) => e.cmd)).toEqual([
      "mkdir -p -- '/workspace/project'",
      "chmod 750 -- '/workspace/project'",
    ]);
    const write = plane.sent.find((s) => s.req.op?.$case === "fsWrite")?.req.op;
    expect(write?.$case === "fsWrite" && write.fsWrite.runAs).toBe("builder");
  });

  test("a manifest applied as another user is refused when the agent lacks runAs", async () => {
    const { plane, client } = setup();
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    await expect(
      session.materializeEntry({
        path: "project",
        entry: { type: "dir" } as never,
        runAs: "builder",
      }),
    ).rejects.toThrow("does not support runAs");
    expect(plane.execs).toEqual([]);
  });

  test("runAs is refused, never dropped, when the agent stops advertising it after a check", async () => {
    const { plane, client } = setup();
    plane.runAs = true;
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    const resolve = plane.resolveConnection.bind(plane);
    // The capability check sees run-as; the agent then reconnects without it
    // before the command is dispatched.
    plane.resolveConnection = async (input) => {
      const connection = await resolve(input);
      plane.runAs = false;
      return connection;
    };
    await expect(
      session.materializeEntry({
        path: "project",
        entry: { type: "dir" } as never,
        runAs: "builder",
      }),
    ).rejects.toThrow("does not support runAs");
    expect(plane.execs).toEqual([]);
    // A compute agent runs as root: every other runAs operation is refused
    // rather than run as root, and nothing reaches the agent.
    setSelfhostedApplyDiff(applyDiff);
    const sentBefore = plane.sent.length;
    for (const attempt of [
      () => session.exec({ cmd: "id -u", runAs: "builder" }),
      () => session.readFile({ path: "/workspace/a.txt", runAs: "builder" }),
      () => session.writeFile({ path: "/workspace/a.txt", content: "x", runAs: "builder" }),
      () => session.createEditor("builder").deleteFile({ path: "a.txt" }),
    ]) {
      await expect(attempt()).rejects.toThrow("runAs");
    }
    expect(plane.execs).toEqual([]);
    expect(plane.sent.length).toBe(sentBefore);
  });

  test("a transactional runAs write is refused when the same agent stops advertising run-as before begin", async () => {
    const { plane, client } = setup();
    plane.runAs = true;
    plane.transactional = true;
    plane.transactionalMachine = true;
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    const instance = plane.sessions.get(session.state.enrollmentId);
    const before = plane.sent.length;
    const resolve = plane.resolveConnection.bind(plane);
    // The write's own admission and its base-content check see run-as; the same
    // connection then stops advertising it right before the transfer begins.
    plane.resolveConnection = async (input) => {
      if (plane.sent.slice(before).some((s) => s.req.op?.$case === "fsStat")) plane.runAs = false;
      return await resolve(input);
    };
    await expect(
      session.writeFile({
        path: "/workspace/big.txt",
        content: "x".repeat(300 * 1024),
        runAs: "builder",
      }),
    ).rejects.toThrow("runAs");
    expect(plane.sessions.get(session.state.enrollmentId)).toBe(instance);
    expect(plane.uploads.size).toBe(0);
    expect(plane.sent.slice(before).some((s) => s.req.op?.$case === "opStart")).toBe(false);
  });

  test("resumeExact of a sandbox the control service no longer has is an unavailable instance", async () => {
    const { client } = setup();
    const created = await client.create(undefined, { opengeniCreateIdentity: identity });
    const state = await client.deserializeSessionState(
      await client.serializeSessionState(created.state),
    );
    await client.delete(state);
    await expect(client.resumeExact(state)).rejects.toBeInstanceOf(
      SandboxExactResumeInstanceUnavailableError,
    );
  });

  test("delete removes the sandbox and revokes its enrollment, and is idempotent", async () => {
    const { control, plane, client } = setup();
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    await session.delete();
    await session.delete();
    expect(control.boxes.size).toBe(0);
    expect(plane.revoked).toEqual([session.state.enrollmentId, session.state.enrollmentId]);
  });

  test("serialized state round-trips the sandbox and enrollment identity", async () => {
    const { client } = setup();
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    const serialized = await client.serializeSessionState(session.state);
    expect(serialized).toMatchObject({
      stateVersion: 1,
      sandboxId: session.state.sandboxId,
      enrollmentId: session.state.enrollmentId,
      workspaceId: WORKSPACE,
      accountId: ACCOUNT,
      sandboxGroupId: GROUP,
      workspacePersistence: "tar",
    });
    const restored = await client.deserializeSessionState(JSON.parse(JSON.stringify(serialized)));
    expect(restored.sandboxId).toBe(session.state.sandboxId);
    expect(restored.manifest.root).toBe("/workspace");
    await expect(
      client.deserializeSessionState({ ...serialized, stateVersion: 2 }),
    ).rejects.toBeInstanceOf(SandboxConfigError);
  });

  test("the lease envelope names the sandbox and enrollment where the sweeps look", async () => {
    // The stale-enrollment inventory, its revoke and the orphan sweep's record
    // check read sessionState.providerState.{enrollmentId,sandboxId} of the
    // lease envelope; this is the shape the worker persists.
    const { client } = setup();
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    const envelope = await serializeEstablishedSandboxEnvelope({
      client,
      session,
      sessionState: session.state,
      instanceId: session.state.sandboxId,
      backendId: client.backendId,
    });
    expect(envelope).toMatchObject({
      backendId: "compute",
      sessionState: {
        providerState: {
          sandboxId: session.state.sandboxId,
          enrollmentId: session.state.enrollmentId,
        },
      },
    });
  });

  test("a turn binding shares the sandbox state and wake gate", async () => {
    const { client } = setup();
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    const bound = session.bindTurn({ terminalScopeId: "chat-1" });
    expect(bound.state).toBe(session.state);
    expect(bound.gate).toBe(session.gate);
    expect(bound.backendId).toBe("compute");
  });

  test("a workspace transfer job yields into the turn's internal custody, never a visible command", async () => {
    const { client, plane } = setup();
    const created = await client.create(undefined, { opengeniCreateIdentity: identity });
    const internal: Array<{ opId: string; purpose: string }> = [];
    const session = created.bindTurn({
      adoptBackgroundCommand: async () => {
        throw new Error("never a visible command");
      },
      retainInternalJob: async (input) => {
        internal.push({ opId: input.opId, purpose: input.purpose });
        return { commandId: "internal-transfer" };
      },
    });
    // The box's agent answers, then holds the transfer job running.
    expect((await session.exec({ cmd: "echo ready" })).exitCode).toBe(0);
    const agentId = session.state.enrollmentId;
    const runner = (
      plane as unknown as { runner(agentId: string, instance: string): FakeOpRunner }
    ).runner(agentId, plane.sessions.get(agentId)!);
    runner.script("call_compute_transfer:0", { frames: [], live: true, holdUntilCancel: true });
    const startedAt = Date.now();
    const result = await runWithToolCallCorrelation("call_compute_transfer", () =>
      session.execRetainedJob({ cmd: "bash run.sh", yieldTimeMs: 50 }),
    );
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(result).toMatchObject({ exitCode: null, backgroundCommandId: "internal-transfer" });
    expect(internal).toEqual([{ opId: "call_compute_transfer:0", purpose: "workspace_transfer" }]);
    expect(runner.runs.get("call_compute_transfer:0")?.exit.cancelled).toBe(false);
  });

  test("large writes are machine-addressed transactions under one exact epoch", async () => {
    const { client, plane } = setup();
    plane.transactional = true;
    plane.transactionalMachine = true;
    // Larger than one chunk, so the agent's transactional upload engine runs.
    const big = "x".repeat(300 * 1024);
    const session = await client.create(
      {
        manifest: new Manifest({
          root: "/workspace",
          entries: { "setup.txt": { type: "file", content: big } },
        }),
      },
      { opengeniCreateIdentity: identity },
    );
    await session.bindTurn({}).writeFile({ path: "/workspace/turn.txt", content: big });
    const resumed = await client.resume(await client.serializeSessionState(session.state));
    await resumed.writeFile({ path: "/workspace/later.txt", content: big });

    for (const name of ["setup.txt", "turn.txt", "later.txt"]) {
      const read = await resumed.readFile({ path: `/workspace/${name}` });
      expect(read.byteLength).toBe(big.length);
    }
    // The manifest writes in chunks; the two large writes were transactions.
    expect(plane.uploads.size).toBe(2);
    expect(plane.sent.every((s) => s.req.epoch === 0)).toBe(true);
  });

  test("an agent without machine-addressed transactions refuses large writes up front", async () => {
    const { client, plane } = setup();
    plane.transactional = true;
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    await session.writeFile({ path: "/workspace/small.txt", content: "fits" });
    const error = await session
      .writeFile({ path: "/workspace/big.txt", content: "x".repeat(300 * 1024) })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SelfhostedControlError);
    expect(plane.uploads.size).toBe(0);
  });

  test("a session whose sandbox was deleted reaches no agent", async () => {
    const { client, plane } = setup();
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    await client.delete(await client.serializeSessionState(session.state));
    const sent = plane.sent.length;
    const error = await session
      .writeFile({ path: "/workspace/late.txt", content: "stale" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(plane.sent.slice(sent).some((s) => s.req.op?.$case === "fsWrite")).toBe(false);
  });
});

describe("compute control service client", () => {
  test("maps error codes to typed kinds and only retries retryable ones", async () => {
    const control = new FakeControlService();
    controls.push(control);
    const wrongKey = new ComputeControlClient({
      baseUrl: control.url,
      apiKey: "wrong",
      sleep: async () => {},
    });
    const error = await wrongKey.get("nope").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ComputeControlError);
    expect((error as ComputeControlError).kind).toBe("unauthorized");
    expect((error as ComputeControlError).retryable).toBe(false);
    expect(control.requests).toHaveLength(1);

    const client = new ComputeControlClient({
      baseUrl: control.url,
      apiKey: "control-key",
      sleep: async () => {},
    });
    const body = {
      request_id: "req-1",
      vcpus: 1,
      memory_mib: 512,
      metadata: {},
      init: {
        env_vars: {},
        agent: {
          workspace_id: WORKSPACE,
          agent_id: "a",
          workspace_root: "/workspace",
          desktop: false,
        },
      },
    };
    const view = await client.create(body);
    const mismatch = await client.create({ ...body, vcpus: 2 }).catch((e: unknown) => e);
    expect((mismatch as ComputeControlError).kind).toBe("request_mismatch");
    expect((mismatch as ComputeControlError).retryable).toBe(false);
    await client.delete(view.id);
    const gone = await client.create(body).catch((e: unknown) => e);
    expect((gone as ComputeControlError).kind).toBe("request_gone");
  });

  test("a body that stalls after the headers ends with the timeout or the caller's signal", async () => {
    let status = 200;
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              // Headers and a first byte, then nothing more.
              controller.enqueue(new TextEncoder().encode(status === 200 ? "[" : "{"));
            },
          }),
          { status, headers: { "content-type": "application/json" } },
        ),
    });
    try {
      const baseUrl = `http://127.0.0.1:${server.port}`;
      let started = Date.now();
      const timedOut = await new ComputeControlClient({
        baseUrl,
        apiKey: "control-key",
        requestTimeoutMs: 200,
        maxAttempts: 1,
      })
        .list({})
        .catch((e: unknown) => e);
      expect(timedOut).toBeInstanceOf(ComputeControlError);
      expect((timedOut as ComputeControlError).kind).toBe("transport");
      expect(Date.now() - started).toBeLessThan(3_000);

      const stop = new AbortController();
      setTimeout(() => stop.abort(), 100);
      started = Date.now();
      const stopped = await new ComputeControlClient({
        baseUrl,
        apiKey: "control-key",
        requestTimeoutMs: 60_000,
        signal: stop.signal,
      })
        .list({})
        .catch((e: unknown) => e);
      expect(stopped).toBeInstanceOf(ComputeControlError);
      expect(Date.now() - started).toBeLessThan(3_000);

      // An error answer whose body stalls still ends, with its status.
      status = 503;
      started = Date.now();
      const failed = await new ComputeControlClient({
        baseUrl,
        apiKey: "control-key",
        requestTimeoutMs: 200,
        maxAttempts: 1,
      })
        .delete("sbx")
        .catch((e: unknown) => e);
      expect((failed as ComputeControlError).status).toBe(503);
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      await server.stop(true);
    }
  });

  test("delete of an absent sandbox succeeds; request lookups and link keys", async () => {
    const control = new FakeControlService();
    controls.push(control);
    const client = new ComputeControlClient({ baseUrl: control.url, apiKey: "control-key" });
    await client.delete("gone");
    expect(await client.lookupRequest("never")).toEqual({ state: "none" });
    const view = await client.create({
      request_id: "req-2",
      vcpus: 1,
      memory_mib: 512,
      metadata: {},
      init: {
        env_vars: {},
        agent: {
          workspace_id: WORKSPACE,
          agent_id: "a",
          workspace_root: "/workspace",
          desktop: false,
        },
      },
    });
    expect(await client.lookupRequest("req-2")).toMatchObject({
      state: "live",
      sandbox: { id: view.id, agent: { workspace: WORKSPACE, agent: "a" } },
    });
    await client.delete(view.id);
    expect(await client.lookupRequest("req-2")).toEqual({ state: "gone" });
    expect(await client.linkKeys()).toEqual({ team: "opengeni", keys: [] });
  });

  test("templates are captured, looked up and deleted; a taken name is not retried", async () => {
    const control = new FakeControlService();
    controls.push(control);
    const client = new ComputeControlClient({
      baseUrl: control.url,
      apiKey: "control-key",
      sleep: async () => {},
    });
    control.boxes.set("sbx-src", { id: "sbx-src", body: {}, createdMs: 1 });
    const captured = await client.captureTemplate("sbx-src", "env-a", { timeoutMs: 5_000 });
    expect(captured).toMatchObject({ id: "tpl-1", name: "env-a", source: "sbx-src" });
    expect(control.requests.at(-1)).toMatchObject({
      method: "POST",
      path: "/v1/sandboxes/sbx-src/templates",
      body: { name: "env-a" },
    });

    const before = control.requests.length;
    const taken = await client.captureTemplate("sbx-src", "env-a").catch((e: unknown) => e);
    expect((taken as ComputeControlError).kind).toBe("exists");
    expect((taken as ComputeControlError).retryable).toBe(false);
    expect(control.requests.length).toBe(before + 1);

    expect(await client.getTemplate("env-a")).toMatchObject({ id: "tpl-1" });
    expect(await client.getTemplate("tpl-1")).toMatchObject({ name: "env-a" });
    expect(await client.getTemplate("never")).toBeNull();
    await client.deleteTemplate("tpl-1");
    // Already gone is success.
    await client.deleteTemplate("tpl-1");
    expect(await client.getTemplate("env-a")).toBeNull();
  });

  test("no_capacity is asked once more only when answered quickly, stays retryable; other 503s are still re-asked", async () => {
    let code = "no_capacity";
    let requests = 0;
    let clock = 0;
    let answerTakesMs = 0;
    const server = Bun.serve({
      port: 0,
      fetch: () => {
        requests += 1;
        clock += answerTakesMs;
        return Response.json({ code, message: "every host is full" }, { status: 503 });
      },
    });
    try {
      const client = new ComputeControlClient({
        baseUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "control-key",
        maxAttempts: 4,
        sleep: async () => {},
        now: () => clock,
      });
      const created = await client
        .create({
          request_id: "req-full",
          vcpus: 1,
          memory_mib: 512,
          metadata: {},
          init: {
            env_vars: {},
            agent: {
              workspace_id: WORKSPACE,
              agent_id: "a",
              workspace_root: "/workspace",
              desktop: false,
            },
          },
        })
        .catch((e: unknown) => e);
      expect((created as ComputeControlError).kind).toBe("no_capacity");
      expect((created as ComputeControlError).retryable).toBe(true);
      // A quick answer (no elastic wait) is asked once more, never four times.
      expect(requests).toBe(2);
      // One the service waited on is not asked again.
      answerTakesMs = 90_000;
      const woken = await client.wake("sbx-full").catch((e: unknown) => e);
      expect((woken as ComputeControlError).kind).toBe("no_capacity");
      expect(requests).toBe(3);
      code = "unavailable";
      await expect(client.wake("sbx-full")).rejects.toBeInstanceOf(ComputeControlError);
      expect(requests).toBe(7);
    } finally {
      server.stop(true);
    }
  });

  test("a capture is asked once even when the client retries other requests", async () => {
    let captures = 0;
    const server = Bun.serve({
      port: 0,
      fetch: () => {
        captures += 1;
        return new Response("busy", { status: 503 });
      },
    });
    try {
      const client = new ComputeControlClient({
        baseUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "control-key",
        maxAttempts: 3,
        sleep: async () => {},
      });
      await expect(client.captureTemplate("sbx", "env-once")).rejects.toBeInstanceOf(
        ComputeControlError,
      );
      expect(captures).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("a capture's own timeout outlasts the client's request timeout", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return Response.json({ id: "tpl-slow", image: "img", source: "sbx" });
      },
    });
    try {
      const client = new ComputeControlClient({
        baseUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "control-key",
        requestTimeoutMs: 50,
        maxAttempts: 1,
        sleep: async () => {},
      });
      expect(await client.captureTemplate("sbx", "env-slow", { timeoutMs: 2_000 })).toMatchObject({
        id: "tpl-slow",
      });
      await expect(client.getTemplate("env-slow")).rejects.toBeInstanceOf(ComputeControlError);
    } finally {
      server.stop(true);
    }
  });
});

describe("compute environment templates", () => {
  const settings = {
    computeApiUrl: "https://compute.test/",
    computeApiKey: "control-key",
  } as never;
  const REQUEST = "0f0e0d0c-0b0a-4908-8706-050403020100";

  test("a build captures its live sandbox under the build's own name", async () => {
    const captured: Array<{ sandboxId: string; name: string }> = [];
    const built = await buildComputeEnvironmentTemplate(
      {
        settings,
        session: { state: { sandboxId: "sbx-build" } },
        requestId: REQUEST,
        timeoutMs: 1,
      },
      {
        linkKeys: async () => ({ team: "team-build", keys: [] }),
        captureTemplate: async (sandboxId, name) => {
          captured.push({ sandboxId, name });
          return {
            id: "tpl-9",
            name,
            image: "blake3-9",
            source: sandboxId,
            vcpus: 2,
            memory_mib: 4096,
            disk_mib: 1,
            created_ms: 1,
          };
        },
        getTemplate: async () => {
          throw new Error("not asked");
        },
      },
    );
    expect(captured).toEqual([{ sandboxId: "sbx-build", name: `opengeni-environment-${REQUEST}` }]);
    expect(built).toEqual({
      provider: "compute",
      backend: "compute",
      imageId: "tpl-9",
      imageDigest: "blake3-9",
      providerBindingKey: "compute:https://compute.test:team-build",
      providerBinding: { provider: "compute", apiUrl: "https://compute.test", team: "team-build" },
      created: true,
    });
  });

  test("a name another build already captured is reused and not this build's", async () => {
    const built = await buildComputeEnvironmentTemplate(
      {
        settings,
        session: { state: { sandboxId: "sbx-build" } },
        requestId: REQUEST,
        timeoutMs: 1,
      },
      {
        linkKeys: async () => ({ team: "team-build", keys: [] }),
        captureTemplate: async () => {
          throw new ComputeControlError({ kind: "exists", status: 409, message: "exists" });
        },
        getTemplate: async (key) => ({
          id: "tpl-earlier",
          name: key,
          image: "blake3-earlier",
          source: "sbx-earlier",
          vcpus: 2,
          memory_mib: 4096,
          disk_mib: 1,
          created_ms: 1,
        }),
      },
    );
    expect(built.imageId).toBe("tpl-earlier");
    expect(built.created).toBe(false);
  });

  test("a capture whose answer was lost is found by name and is this build's", async () => {
    let captures = 0;
    const built = await buildComputeEnvironmentTemplate(
      {
        settings,
        session: { state: { sandboxId: "sbx-build" } },
        requestId: REQUEST,
        timeoutMs: 1,
      },
      {
        linkKeys: async () => ({ team: "team-build", keys: [] }),
        captureTemplate: async () => {
          captures += 1;
          throw new ComputeControlError({ kind: "transport", status: null, message: "timed out" });
        },
        getTemplate: async (key) => ({
          id: "tpl-lost",
          name: key,
          image: "blake3-lost",
          source: "sbx-build",
          vcpus: 2,
          memory_mib: 4096,
          disk_mib: 1,
          created_ms: 1,
        }),
      },
    );
    expect(captures).toBe(1);
    expect(built).toMatchObject({ imageId: "tpl-lost", created: true });
  });

  test("a lost capture with nothing under its name fails, and a cancelled one is not looked up", async () => {
    const lost = new ComputeControlError({ kind: "transport", status: null, message: "timed out" });
    let lookups = 0;
    const control = {
      linkKeys: async () => ({ team: "team-build", keys: [] }),
      captureTemplate: async () => {
        throw lost;
      },
      getTemplate: async () => {
        lookups += 1;
        return null;
      },
    };
    const input = {
      settings,
      session: { state: { sandboxId: "sbx-build" } },
      requestId: REQUEST,
      timeoutMs: 1,
    };
    await expect(buildComputeEnvironmentTemplate(input, control)).rejects.toBe(lost);
    expect(lookups).toBe(1);
    const stop = new AbortController();
    stop.abort();
    await expect(
      buildComputeEnvironmentTemplate({ ...input, signal: stop.signal }, control),
    ).rejects.toBe(lost);
    expect(lookups).toBe(1);
  });

  test("a build never inherits a turn's lookup that fails", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return new Response("down", { status: 503 });
      },
    });
    try {
      const own = {
        computeApiUrl: `http://127.0.0.1:${server.port}`,
        computeApiKey: "shared-key",
      } as never;
      const turn = resolveComputeProviderBinding(own).catch((error: unknown) => error);
      const build = await resolveComputeProviderBinding(own, {
        linkKeys: async () => ({ team: "team-b", keys: [] }),
      });
      expect(build.binding.team).toBe("team-b");
      expect(await turn).toBeInstanceOf(Error);
      // A resolved team is then shared with turns.
      expect((await resolveComputeProviderBinding(own)).binding.team).toBe("team-b");
    } finally {
      server.stop(true);
    }
  });

  test("a turn's failed team lookup is asked once and remembered briefly", async () => {
    let asks = 0;
    const server = Bun.serve({
      port: 0,
      fetch: () => {
        asks += 1;
        return new Response("down", { status: 503 });
      },
    });
    try {
      const own = {
        computeApiUrl: `http://127.0.0.1:${server.port}`,
        computeApiKey: "turn-key",
      } as never;
      let clock = 1_000_000;
      const now = () => clock;
      await expect(resolveComputeProviderBinding(own, undefined, now)).rejects.toBeDefined();
      expect(asks).toBe(1);
      await expect(resolveComputeProviderBinding(own, undefined, now)).rejects.toBeDefined();
      expect(asks).toBe(1);
      clock += COMPUTE_BINDING_FAILURE_CACHE_MS;
      await expect(resolveComputeProviderBinding(own, undefined, now)).rejects.toBeDefined();
      expect(asks).toBe(2);
    } finally {
      server.stop(true);
    }
  });

  test("a build needs the live sandbox and a UUID request id", async () => {
    const control = {
      linkKeys: async () => ({ team: "team-build", keys: [] }),
      captureTemplate: async () => {
        throw new Error("not asked");
      },
      getTemplate: async () => null,
    };
    await expect(
      buildComputeEnvironmentTemplate(
        { settings, session: {}, requestId: REQUEST, timeoutMs: 1 },
        control,
      ),
    ).rejects.toThrow("live sandbox");
    expect(() => computeEnvironmentTemplateName("not-a-uuid")).toThrow();
    expect(computeEnvironmentTemplateName(REQUEST)).toHaveLength(57);
  });

  test("the template namespace is the key's team, and a failed lookup is asked again", async () => {
    const own = { computeApiUrl: "https://compute-binding.test", computeApiKey: "k1" } as never;
    let asks = 0;
    const failing = {
      linkKeys: async () => {
        asks += 1;
        throw new Error("unreachable");
      },
    };
    await expect(resolveComputeProviderBinding(own, failing)).rejects.toThrow("unreachable");
    const working = {
      linkKeys: async () => {
        asks += 1;
        return { team: "team-a", keys: [] };
      },
    };
    expect((await resolveComputeProviderBinding(own, working)).key).toBe(
      "compute:https://compute-binding.test:team-a",
    );
    expect((await resolveComputeProviderBinding(own, working)).key).toBe(
      "compute:https://compute-binding.test:team-a",
    );
    expect(asks).toBe(2);
  });
});

describe("compute at the transport points", () => {
  test("compute and Connected Machines use the agent transport; managed providers do not", () => {
    expect(usesAgentTransport("compute")).toBe(true);
    expect(usesAgentTransport("selfhosted")).toBe(true);
    expect(usesAgentTransport("modal")).toBe(false);
    expect(usesAgentTransport(null)).toBe(false);
  });

  test("only the control service's proof that the sandbox is gone counts as provider loss", () => {
    const gone = new SandboxExactResumeInstanceUnavailableError("compute", "sbx-1");
    expect(classifyProviderSandboxFailure("compute", gone).kind).toBe("not_found");
    expect(isProviderSandboxGoneDuringRoutedOperation("compute", gone)).toBe(true);
    // The agent's own not-found and offline answers concern files and
    // connections, never the sandbox.
    const fileMissing = Object.assign(new Error("No such file"), {
      status: 404,
      code: "NOT_FOUND",
    });
    expect(classifyProviderSandboxFailure("compute", fileMissing).kind).toBe("other");
    const offline = new SelfhostedControlError({
      message: "agent offline",
      code: ErrorCode.ERROR_CODE_AGENT_OFFLINE,
      reason: "agent_offline",
      retryable: false,
    });
    expect(classifyProviderSandboxFailure("compute", offline).kind).toBe("other");
    expect(isProviderSandboxGoneDuringRoutedOperation("compute", offline)).toBe(false);
  });

  test("a compute desktop is the agent's relay framebuffer", () => {
    const caps = negotiateCapabilities({
      sessionId: "00000000-0000-0000-0000-000000000001",
      backend: "compute",
      os: "linux",
      liveness: "warm",
      leaseEpoch: 1,
      desktopEnabled: true,
    });
    expect(caps.DesktopStream.transport).toBe("relay-frames");
    expect(caps.DesktopStream.client).toBe("frames");
    expect(caps.DesktopStream.mode).toBe("read-only");
    const modal = negotiateCapabilities({
      sessionId: "00000000-0000-0000-0000-000000000001",
      backend: "modal",
      os: "linux",
      liveness: "warm",
      leaseEpoch: 1,
      desktopEnabled: true,
    });
    expect(modal.DesktopStream.transport).toBe("vnc-ws");
  });
});

describe("waking a compute sandbox for an exact-locator request", () => {
  const ENROLLMENT = "44444444-4444-4444-8444-444444444444";
  const subject = `agent.${WORKSPACE}.${ENROLLMENT}.connection.launch.rpc`;

  test("wakes the enrollment's sandbox at most once per interval and keeps retrying", async () => {
    let nowMs = 0;
    const wakes: string[] = [];
    const lookups: Array<{ workspaceId: string; enrollmentId: string }> = [];
    const onNoResponders = wakeComputeSandboxOnNoResponders({
      control: {
        wake: async (sandboxId) => {
          wakes.push(sandboxId);
          return {} as never;
        },
      },
      sandboxOf: async (agent) => {
        lookups.push(agent);
        return "box-1";
      },
      connectionCurrent: async () => true,
      now: () => nowMs,
    });
    expect(await onNoResponders(subject)).toBe(true);
    nowMs = 1_000;
    expect(await onNoResponders(subject)).toBe(true);
    nowMs = 6_000;
    expect(await onNoResponders(subject)).toBe(true);
    expect(wakes).toEqual(["box-1", "box-1"]);
    expect(lookups).toEqual([{ workspaceId: WORKSPACE, enrollmentId: ENROLLMENT }]);
  });

  test("a Connected Machine is never woken; a deleted sandbox stops the retries", async () => {
    const wakes: string[] = [];
    const machine = wakeComputeSandboxOnNoResponders({
      control: {
        wake: async (sandboxId) => {
          wakes.push(sandboxId);
          return {} as never;
        },
      },
      sandboxOf: async () => null,
      connectionCurrent: async () => true,
    });
    expect(await machine(subject)).toBe(true);
    expect(await machine("not.an.agent.subject")).toBe(true);
    expect(wakes).toEqual([]);
    const gone = wakeComputeSandboxOnNoResponders({
      control: {
        wake: async () => {
          throw new ComputeControlError({ kind: "not_found", status: 404, message: "gone" });
        },
      },
      sandboxOf: async () => "box-1",
      connectionCurrent: async () => true,
    });
    expect(await gone(subject)).toBe(false);
  });

  test("a request bound to a replaced connection wakes nothing and stops retrying", async () => {
    const wakes: string[] = [];
    const lookups: unknown[] = [];
    const checked: string[] = [];
    const onNoResponders = wakeComputeSandboxOnNoResponders({
      control: {
        wake: async (sandboxId) => {
          wakes.push(sandboxId);
          return {} as never;
        },
      },
      sandboxOf: async (agent) => {
        lookups.push(agent);
        return "box-1";
      },
      connectionCurrent: async (asked) => {
        checked.push(asked);
        return false;
      },
    });
    expect(await onNoResponders(subject)).toBe(false);
    expect(checked).toEqual([subject]);
    expect(wakes).toEqual([]);
    expect(lookups).toEqual([]);
  });

  test("a failed lookup is asked again, and a failed wake keeps retrying", async () => {
    let lookups = 0;
    let nowMs = 0;
    const onNoResponders = wakeComputeSandboxOnNoResponders({
      control: {
        wake: async () => {
          throw new ComputeControlError({ kind: "unavailable", status: 503, message: "busy" });
        },
      },
      sandboxOf: async () => {
        lookups += 1;
        if (lookups === 1) throw new Error("database unavailable");
        return "box-1";
      },
      connectionCurrent: async () => true,
      now: () => nowMs,
    });
    expect(await onNoResponders(subject)).toBe(true);
    nowMs = 10_000;
    expect(await onNoResponders(subject)).toBe(true);
    expect(lookups).toBe(2);
  });
});

describe("an operation whose agent restarts", () => {
  // The VM dies and boots fresh on its disk: the host still takes requests
  // for the old agent connection and holds them, and the new agent comes up
  // with a new connection instance.
  function restartAgent(plane: FakeAgentPlane, agentId: string, afterMs: number): string {
    const old = plane.sessions.get(agentId)!;
    plane.heldInstances.add(old);
    setTimeout(() => plane.open(agentId), afterMs);
    return old;
  }

  test("an exec in flight ends as lost once the new agent is live, and the next one runs", async () => {
    const { plane, client, control } = setup({ controlTimeoutMs: 500, execTimeoutMs: 30_000 });
    plane.natsTransport = true;
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    expect((await session.exec({ cmd: "echo hi" })).exitCode).toBe(0);
    const old = restartAgent(plane, session.state.enrollmentId, 200);
    const startedAt = Date.now();
    const error = await session.exec({ cmd: "echo again" }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(String(error)).toMatch(/was replaced/);
    // Well inside the exec's own 30 s timeout and the 120 s recovery allowance.
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(control.wakes).toBe(0);
    const next = await session.exec({ cmd: "echo after" });
    expect(next.exitCode).toBe(0);
    expect(plane.sent.at(-1)?.subject.split(".")[4]).not.toBe(old);
  }, 20_000);

  test("a read in flight across the restart is read again from the new agent", async () => {
    const { plane, client, control } = setup({ controlTimeoutMs: 500 });
    plane.natsTransport = true;
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    await session.writeFile({ path: "/workspace/r.txt", content: "kept" });
    const old = restartAgent(plane, session.state.enrollmentId, 200);
    const startedAt = Date.now();
    const bytes = await session.readFile({ path: "/workspace/r.txt" });
    expect(new TextDecoder().decode(bytes)).toBe("kept");
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(control.wakes).toBe(0);
    const reads = plane.sent.filter((s) => s.req.op?.$case === "fsRead");
    expect(reads.at(-1)?.subject.split(".")[4]).not.toBe(old);
  }, 20_000);

  test("a request bound to the old connection never wakes the sandbox; one to the live connection does", async () => {
    const { plane, client, control } = setup();
    plane.natsTransport = true;
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    expect((await session.exec({ cmd: "echo hi" })).exitCode).toBe(0);
    const agentId = session.state.enrollmentId;
    const old = plane.sessions.get(agentId)!;
    const oldSubject = `agent.${WORKSPACE}.${agentId}.connection.${old}.rpc`;
    // The VM booted fresh: its new agent holds the connection, and nothing
    // answers the old one.
    const fresh = plane.open(agentId);
    const transportHandler = plane.onNoResponders!;
    expect(await transportHandler(oldSubject)).toBe(false);
    expect(control.wakes).toBe(0);
    // The session-level resend after a no-responder answer stops too.
    const waking = new ComputeWakingControlRpc(
      { request: async (_subject, req) => offlineControlResponse(req.requestId, true) },
      new ComputeWakeGate({
        control: {
          wake: async () => {
            control.wakes += 1;
            return {} as never;
          },
        },
        sandboxId: "box",
        enrollmentId: agentId,
        resolveConnection: async () =>
          await plane.resolveConnection({ workspaceId: WORKSPACE, enrollmentId: agentId }),
        probe: async () => true,
        readyTimeoutMs: 2_000,
      }),
      agentId,
    );
    const answer = await waking.request(oldSubject, pingRequestFor(), { timeoutMs: 100 });
    expect(answer.error?.code).toBe(ErrorCode.ERROR_CODE_AGENT_OFFLINE);
    expect(control.wakes).toBe(0);
    // Even a transport returning a plain never-sent reply must not trip the
    // outer wake loop when the request was housekeeping on a live subject.
    const liveSubject = `agent.${WORKSPACE}.${agentId}.connection.${fresh}.rpc`;
    const housekeeping: ControlRpc = waking;
    await housekeeping.request(liveSubject, pingRequestFor(), { timeoutMs: 100, noWake: true });
    expect(control.wakes).toBe(0);
    // No host serves the sandbox at all (it sleeps unplaced): the live
    // connection's request wakes it.
    plane.sessions.delete(agentId);
    expect(await transportHandler(liveSubject)).toBe(true);
    expect(control.wakes).toBe(1);
  }, 20_000);

  test("a no-responder whose recovery window was spent is neither woken for nor sent again", async () => {
    let sends = 0;
    let wakes = 0;
    const waking = new ComputeWakingControlRpc(
      {
        request: async (_subject, req) => {
          sends += 1;
          const answer = offlineControlResponse(req.requestId, true);
          answer.error!.detail[RESPONDER_WAIT_EXHAUSTED_DETAIL_KEY] = "1";
          return answer;
        },
      },
      new ComputeWakeGate({
        control: {
          wake: async () => {
            wakes += 1;
            return {} as never;
          },
        },
        sandboxId: "box",
        enrollmentId: "agent",
        resolveConnection: async () => null,
        probe: async () => true,
        readyTimeoutMs: 2_000,
      }),
      "agent",
    );
    const subject = `agent.${WORKSPACE}.agent.connection.c1.rpc`;
    const answer = await waking.request(subject, pingRequestFor(), { timeoutMs: 100 });
    expect(answer.error?.detail[RESPONDER_WAIT_EXHAUSTED_DETAIL_KEY]).toBe("1");
    expect(sends).toBe(1);
    expect(wakes).toBe(0);
  });

  test("an exec whose agent never answers ends at its own timeout, start included", async () => {
    const { plane, client } = setup({ controlTimeoutMs: 500, execTimeoutMs: 1_000 });
    plane.natsTransport = true;
    const session = await client.create(undefined, { opengeniCreateIdentity: identity });
    expect((await session.exec({ cmd: "echo hi" })).exitCode).toBe(0);
    // The same agent connection stays current, but nothing answers on it.
    plane.heldInstances.add(plane.sessions.get(session.state.enrollmentId)!);
    const startedAt = Date.now();
    const error = await session.exec({ cmd: "sleep 600" }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeDefined();
    expect(Date.now() - startedAt).toBeLessThan(15_000);
  }, 30_000);
});

describe("an exec whose agent stops answering and does not come back", () => {
  // The live repro (staging, 2026-11-04): the agent's program was moved away
  // and the agent killed. The host keeps the agent's session and holds every
  // request, and production execs have no deadline, so the next command
  // waited with no event until the chat was paused 11 minutes later.
  async function deadAgent(
    recover: (
      machine: UnresponsiveComputeMachine,
      plane: FakeAgentPlane,
    ) => Promise<UnresponsiveAgentRecovery>,
    options: { commands?: number; unresponsiveRecoveryMs?: number } = {},
  ) {
    const { plane, client, control } = setup({
      controlTimeoutMs: 300,
      execTimeoutMs: 0,
      startUnansweredMs: 1_500,
      ...(options.unresponsiveRecoveryMs !== undefined
        ? { unresponsiveRecoveryMs: options.unresponsiveRecoveryMs }
        : {}),
    });
    plane.natsTransport = true;
    const created = await client.create(undefined, { opengeniCreateIdentity: identity });
    const session = (created as ComputeSandboxSession).bindTurn({
      recoverUnresponsiveAgent: async (machine) => await recover(machine, plane),
    });
    expect((await session.exec({ cmd: "echo hi" })).exitCode).toBe(0);
    plane.heldInstances.add(plane.sessions.get(session.state.enrollmentId)!);
    const startedAt = Date.now();
    const outcomes = await Promise.all(
      Array.from({ length: options.commands ?? 1 }, async (_, index) =>
        Promise.race([
          session.exec({ cmd: `echo alive-${4 + index}` }).then(
            () => "answered" as const,
            (caught: unknown) => caught,
          ),
          Bun.sleep(15_000).then(() => "still waiting" as const),
        ]),
      ),
    );
    return {
      outcome: outcomes[0],
      outcomes,
      elapsedMs: Date.now() - startedAt,
      control,
      plane,
      session,
    };
  }

  test("ends after the unanswered bound with the box restarted once, and says to re-run", async () => {
    const machines: boolean[] = [];
    const { outcome, elapsedMs, control } = await deadAgent(async (machine) => {
      machines.push(await machine.agentAnswers());
      await machine.restartMachine();
      return "restarted";
    });
    expect(outcome).toBeInstanceOf(SelfhostedControlError);
    const error = outcome as SelfhostedControlError;
    expect(error.agentOffline).toBe(true);
    expect(Number(error.detail[AGENT_UNRESPONSIVE_DETAIL_KEY])).toBeGreaterThanOrEqual(1_500);
    expect(error.detail[AGENT_UNRESPONSIVE_MACHINE_DETAIL_KEY]).toBe("compute");
    expect(error.detail[AGENT_UNRESPONSIVE_RECOVERY_DETAIL_KEY]).toBe("restarted");
    // Asked once, after the agent was found silent, and restarted once.
    expect(machines).toEqual([false]);
    expect(control.restarts).toBe(1);
    expect(elapsedMs).toBeLessThan(8_000);
    // Rendered as the routed session renders a compute box's faults: the
    // bound's words, not the generic offline ones, and not named for a
    // Connected Machine.
    const text = renderSelfhostedFault(error, selfhostedFaultContext("compute"));
    expect(text).toContain(
      "this chat's workspace machine stopped responding and didn't come back. It was restarted; re-run the command.",
    );
    expect(text).not.toStartWith("[connected machine]");
  }, 30_000);

  test("commands that stop together share one recovery: the box restarts once", async () => {
    let recoveries = 0;
    const { outcomes, control } = await deadAgent(
      async (machine) => {
        recoveries += 1;
        if (await machine.agentAnswers()) return "answering";
        await machine.restartMachine();
        return "restarted";
      },
      { commands: 3 },
    );
    expect(recoveries).toBe(1);
    expect(control.restarts).toBe(1);
    for (const outcome of outcomes) {
      expect(outcome).toBeInstanceOf(SelfhostedControlError);
      expect(
        (outcome as SelfhostedControlError).detail[AGENT_UNRESPONSIVE_RECOVERY_DETAIL_KEY],
      ).toBe("restarted");
    }
  }, 30_000);

  test("a recovery that takes too long leaves the command to say the box is restarting", async () => {
    const { outcome, elapsedMs } = await deadAgent(
      async () => await new Promise<UnresponsiveAgentRecovery>(() => {}),
      { unresponsiveRecoveryMs: 500 },
    );
    expect(outcome).toBeInstanceOf(SelfhostedControlError);
    expect((outcome as SelfhostedControlError).detail[AGENT_UNRESPONSIVE_RECOVERY_DETAIL_KEY]).toBe(
      "restarting",
    );
    expect(elapsedMs).toBeLessThan(8_000);
  }, 30_000);

  test("checking whether the agent answers never wakes the box or retries", async () => {
    const { plane, client, control } = setup({ controlTimeoutMs: 300, execTimeoutMs: 0 });
    plane.natsTransport = true;
    const created = await client.create(undefined, { opengeniCreateIdentity: identity });
    const session = (created as ComputeSandboxSession).bindTurn({});
    expect((await session.exec({ cmd: "echo hi" })).exitCode).toBe(0);
    plane.heldInstances.add(plane.sessions.get(session.state.enrollmentId)!);
    const wakes = control.wakes;
    plane.natsRequests.length = 0;
    expect(await session.agentAnswers()).toBe(false);
    await Bun.sleep(300);
    // One ping, marked for the host not to wake the box, and nothing after.
    expect(plane.natsRequests).toEqual([{ op: "ping", noWake: true }]);
    expect(control.wakes).toBe(wakes);
  }, 30_000);

  test("an agent that answers again by then is not restarted", async () => {
    const { outcome, control, session } = await deadAgent(async (machine, plane) => {
      plane.heldInstances.clear();
      if (await machine.agentAnswers()) return "answering";
      await machine.restartMachine();
      return "restarted";
    });
    expect(outcome).toBeInstanceOf(SelfhostedControlError);
    expect((outcome as SelfhostedControlError).detail[AGENT_UNRESPONSIVE_RECOVERY_DETAIL_KEY]).toBe(
      "answering",
    );
    expect(control.restarts).toBe(0);
    expect((await session.exec({ cmd: "echo after" })).exitCode).toBe(0);
  }, 30_000);
});

describe("a box restarted because its agent stopped answering", () => {
  // Staging, 2026-12-04: a box asleep on a full host never woke for the
  // turn's first setup command, so its agent was taken as unresponsive and
  // the box restarted. The next setup command (the rig's marker probe) was
  // admitted at once on the connection the restart had ended, whose record
  // still named it, and failed when the new agent connected: "The machine's
  // agent was replaced before this command's outcome was known".
  async function restartedBox(
    recover: (machine: UnresponsiveComputeMachine) => Promise<UnresponsiveAgentRecovery>,
    options: {
      unresponsiveRecoveryMs?: number;
      bootAfterMs?: number;
      wakeMoves?: boolean;
      failRestarts?: "unavailable" | "busy";
      wakeWaitedUs?: number;
    } = {},
  ) {
    const { plane, client, control } = setup({
      controlTimeoutMs: 300,
      execTimeoutMs: 0,
      startUnansweredMs: 1_500,
      readyTimeoutMs: 8_000,
      ...(options.unresponsiveRecoveryMs !== undefined
        ? { unresponsiveRecoveryMs: options.unresponsiveRecoveryMs }
        : {}),
    });
    plane.natsTransport = true;
    const created = await client.create(undefined, { opengeniCreateIdentity: identity });
    const session = (created as ComputeSandboxSession).bindTurn({
      recoverUnresponsiveAgent: recover,
    });
    const agentId = session.state.enrollmentId;
    expect((await session.exec({ cmd: "echo hi" })).exitCode).toBe(0);
    const old = plane.sessions.get(agentId)!;
    // The host holds requests for the asleep box and never wakes it.
    plane.heldInstances.add(old);
    // The restart ends the old agent; the box boots afresh and its new agent
    // connects a little later. Until then the record still names the old one.
    control.onRestart = () => {
      setTimeout(() => plane.open(agentId), options.bootAfterMs ?? 600);
    };
    // The control service's wake hands the box to a host with room, where it
    // comes up on a new agent connection.
    if (options.wakeMoves) control.onWake = () => void plane.open(agentId);
    if (options.failRestarts) control.failRestarts = options.failRestarts;
    if (options.wakeWaitedUs !== undefined) control.wakeWaitedUs = options.wakeWaitedUs;
    const first = await session.exec({ cmd: "echo repair" }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    return { plane, control, session, old, first };
  }

  test("the next command waits for the restarted box's new agent and runs there once", async () => {
    const { plane, control, session, old, first } = await restartedBox(async (machine) => {
      await machine.restartMachine();
      return "restarted";
    });
    expect((first as SelfhostedControlError).detail[AGENT_UNRESPONSIVE_RECOVERY_DETAIL_KEY]).toBe(
      "restarted",
    );
    expect(control.restarts).toBe(1);
    // Its record is ended too, so every process waits for the new agent.
    expect(plane.released).toEqual([`${session.state.enrollmentId}:${old}`]);
    const result = await session.exec({ cmd: "echo probe" });
    expect(result.exitCode).toBe(0);
    expect(plane.execs.filter((exec) => exec.cmd.includes("echo probe"))).toHaveLength(1);
    const subjects = plane.natsSubjects.filter((subject) => subject.includes(old));
    const after = plane.natsSubjects.slice(plane.natsSubjects.lastIndexOf(subjects.at(-1)!) + 1);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((subject) => !subject.includes(old))).toBe(true);
  }, 30_000);

  test("a command sent while the recovery is still under way waits for it", async () => {
    const { plane, control, session, first } = await restartedBox(
      async (machine) => {
        await Bun.sleep(700);
        await machine.restartMachine();
        return "restarted";
      },
      { unresponsiveRecoveryMs: 100 },
    );
    expect((first as SelfhostedControlError).detail[AGENT_UNRESPONSIVE_RECOVERY_DETAIL_KEY]).toBe(
      "restarting",
    );
    const result = await session.exec({ cmd: "echo probe" });
    expect(result.exitCode).toBe(0);
    expect(control.restarts).toBe(1);
    expect(plane.execs.filter((exec) => exec.cmd.includes("echo probe"))).toHaveLength(1);
  }, 30_000);

  test("a command whose admission outlasts the restarted box's boot says it was never sent", async () => {
    const { plane, session } = await restartedBox(
      async (machine) => {
        await machine.restartMachine();
        return "restarted";
      },
      // The new agent connects only after the next command's ready bound.
      { bootAfterMs: 30_000 },
    );
    const late = await session.exec({ cmd: "echo late" }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(late).toBeInstanceOf(SelfhostedControlError);
    // Proof the setup replay guard needs to run the command again safely.
    expect((late as SelfhostedControlError).neverSent).toBe(true);
    expect(plane.execs.filter((exec) => exec.cmd.includes("echo late"))).toHaveLength(0);
  }, 60_000);

  test("a command stopped while it waits for the recovery is never started", async () => {
    const { plane, session } = await restartedBox(
      async (machine) => {
        await Bun.sleep(700);
        await machine.restartMachine();
        return "restarted";
      },
      { unresponsiveRecoveryMs: 100 },
    );
    const running = runWithToolCallCorrelation("call_stopped", async () => {
      return await session.exec({ cmd: "echo stopped" });
    }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    // The turn is stopped while the command still waits to be admitted.
    await Bun.sleep(100);
    await session.cancelExecCommand("call_stopped:0").catch(() => false);
    const stopped = await running;
    expect(stopped).toBeInstanceOf(SelfhostedControlError);
    expect((stopped as SelfhostedControlError).detail.cancelled).toBe("true");
    expect(plane.execs.filter((exec) => exec.cmd.includes("echo stopped"))).toHaveLength(0);
    // The next command runs normally on the restarted box.
    expect((await session.exec({ cmd: "echo next" })).exitCode).toBe(0);
  }, 30_000);

  test("a command stopped while its start is in flight to a replaced agent is not started on the new one", async () => {
    const { plane, client } = setup({ controlTimeoutMs: 500, execTimeoutMs: 30_000 });
    plane.natsTransport = true;
    const session = (await client.create(undefined, {
      opengeniCreateIdentity: identity,
    })) as ComputeSandboxSession;
    expect((await session.exec({ cmd: "echo hi" })).exitCode).toBe(0);
    const agentId = session.state.enrollmentId;
    const recorded = await plane.resolveConnection({
      workspaceId: WORKSPACE,
      enrollmentId: agentId,
    });
    // The record still names the old connection, but no host serves it: the
    // start is held in its no-responder retries.
    let stale = true;
    const resolve = plane.resolveConnection.bind(plane);
    plane.resolveConnection = async (input) => (stale ? recorded : await resolve(input));
    plane.sessions.delete(agentId);
    const transports: RemoteOperationControl[] = [];
    const running = runWithToolCallCorrelation(
      "call_inflight",
      async () => {
        return await session.exec({ cmd: "echo stopped" });
      },
      { onRemoteOperationTransportSelected: (transport) => transports.push(transport) },
    ).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    await Bun.sleep(300);
    // The turn is stopped as its cancellation fence does it: through the
    // transport bound to the start, whose cancel goes to the old connection.
    expect(transports).toHaveLength(1);
    void transports[0]!.cancelExecCommand!("call_inflight:0").catch(() => false);
    // Then the box comes back on a new agent connection: the start never
    // reached the old one, which would admit it again on the new one.
    plane.open(agentId);
    stale = false;
    const stopped = await running;
    expect(stopped).toBeInstanceOf(SelfhostedControlError);
    expect((stopped as SelfhostedControlError).detail.cancelled).toBe("true");
    expect(plane.execs.filter((exec) => exec.cmd.includes("echo stopped"))).toHaveLength(0);
    expect(transports).toHaveLength(1);
    expect((await session.exec({ cmd: "echo next" })).exitCode).toBe(0);
  }, 30_000);

  test("a restart that was refused keeps the box's connection in use", async () => {
    const { plane, control, session, old, first } = await restartedBox(
      async (machine) => {
        try {
          await machine.restartMachine();
          return "restarted";
        } catch {
          return "restart_failed";
        }
      },
      { failRestarts: "busy" },
    );
    expect(control.restarts).toBe(1);
    expect(plane.released).toEqual([]);
    expect((first as SelfhostedControlError).detail[AGENT_UNRESPONSIVE_RECOVERY_DETAIL_KEY]).toBe(
      "restart_failed",
    );
    // Its agent answers again on the same connection.
    plane.heldInstances.clear();
    const wakes = control.wakes;
    const startedAt = Date.now();
    expect((await session.exec({ cmd: "echo after" })).exitCode).toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(control.wakes).toBe(wakes);
    expect(plane.natsSubjects.at(-1)).toContain(old);
  }, 30_000);

  test("a refused restart whose box was ended anyway starts nothing on the ended agent", async () => {
    const { plane, control, session, old } = await restartedBox(
      async (machine) => {
        try {
          await machine.restartMachine();
          return "restarted";
        } catch {
          return "restart_failed";
        }
      },
      { failRestarts: "busy" },
    );
    expect(control.restarts).toBe(1);
    // An earlier pass of the restart had ended the old agent after all: the
    // record still names it, and the box comes back on a new agent.
    const sentBefore = plane.natsRequests.length;
    setTimeout(() => plane.open(session.state.enrollmentId), 600);
    expect((await session.exec({ cmd: "echo after" })).exitCode).toBe(0);
    expect(plane.execs.filter((exec) => exec.cmd.includes("echo after"))).toHaveLength(1);
    expect(plane.natsSubjects.at(-1)).not.toContain(old);
    // Its old connection was only pinged; the command started on the new one.
    const sent = plane.natsRequests.slice(sentBefore).map((request, index) => ({
      ...request,
      toOld: plane.natsSubjects[sentBefore + index]!.includes(old),
    }));
    expect(sent.some((request) => request.toOld && request.op === "ping")).toBe(true);
    const starts = sent.filter((request) => request.cmd?.includes("echo after"));
    expect(starts.length).toBeGreaterThan(0);
    expect(starts.every((request) => !request.toOld)).toBe(true);
  }, 30_000);

  test("a restart refused as unavailable may have happened, so its connection stays out of use", async () => {
    const { plane, control, session, old, first } = await restartedBox(
      async (machine) => {
        try {
          await machine.restartMachine();
          return "restarted";
        } catch {
          return "host_unavailable";
        }
      },
      { failRestarts: "unavailable" },
    );
    // Never retried: a second restart could end the agent the first brought.
    expect(control.restarts).toBe(1);
    expect(plane.released).toEqual([]);
    expect((first as SelfhostedControlError).detail[AGENT_UNRESPONSIVE_RECOVERY_DETAIL_KEY]).toBe(
      "host_unavailable",
    );
    // The box did restart after all: its new agent connects a little later.
    setTimeout(() => plane.open(session.state.enrollmentId), 600);
    expect((await session.exec({ cmd: "echo after" })).exitCode).toBe(0);
    expect(plane.execs.filter((exec) => exec.cmd.includes("echo after"))).toHaveLength(1);
    expect(plane.natsSubjects.at(-1)).not.toContain(old);
  }, 30_000);

  test("a box the control service's wake moves to a host with room is not restarted", async () => {
    let woken: "answering" | "restarted" | null | undefined;
    const { plane, control, session, old, first } = await restartedBox(
      async (machine) => {
        woken = await machine.wakeAgent!();
        if (woken) return woken;
        await machine.restartMachine();
        return "restarted";
      },
      { wakeMoves: true, wakeWaitedUs: 3_000_000 },
    );
    // It came back on a new agent: booted afresh, so its programs ended.
    expect(woken).toBe("restarted");
    expect(control.wakes).toBe(1);
    expect(control.restarts).toBe(0);
    expect((first as SelfhostedControlError).detail[AGENT_UNRESPONSIVE_RECOVERY_DETAIL_KEY]).toBe(
      "restarted",
    );
    expect((await session.exec({ cmd: "echo after" })).exitCode).toBe(0);
    expect(plane.natsSubjects.at(-1)).not.toContain(old);
  }, 30_000);

  test("a box the wake found running with its agent hung is restarted after a short wait", async () => {
    let woken: "answering" | "restarted" | null | undefined;
    const { control, session, first } = await restartedBox(async (machine) => {
      const startedAt = Date.now();
      woken = await machine.wakeAgent!();
      expect(Date.now() - startedAt).toBeLessThan(12_000);
      if (woken) return woken;
      await machine.restartMachine();
      return "restarted";
    });
    expect(woken).toBeNull();
    expect(control.restarts).toBe(1);
    expect((first as SelfhostedControlError).detail[AGENT_UNRESPONSIVE_RECOVERY_DETAIL_KEY]).toBe(
      "restarted",
    );
    expect((await session.exec({ cmd: "echo after" })).exitCode).toBe(0);
  }, 30_000);

  test("the wake of an unresponsive box is one bounded call, and a held ping does not outlast it", async () => {
    // Staging E2E: on a running box whose agent hangs, a ping after the wake
    // was held for minutes, so the restart came late.
    const never = () => new Promise<never>(() => {});
    const calls: unknown[] = [];
    const gate = new ComputeWakeGate({
      control: {
        wake: async (_id: string, options?: unknown) => {
          calls.push(options);
          return { waited_us: 10, generation: 1, host: "h1" };
        },
      },
      sandboxId: "box",
      enrollmentId: "agent",
      resolveConnection: async () =>
        ({ workspaceId: WORKSPACE, connectionInstanceId: "hung" }) as ComputeAgentConnection,
      probe: async () => await never(),
      readyTimeoutMs: 300,
    });
    const startedAt = Date.now();
    expect(await gate.wakeUnresponsive()).toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(calls).toEqual([{ timeoutMs: 70_000, maxAttempts: 1 }]);
  }, 10_000);

  test("a fleet with no room for the wake ends the recovery at once with that answer", async () => {
    let wakes = 0;
    let connections = 0;
    const gate = new ComputeWakeGate({
      control: {
        wake: async () => {
          wakes += 1;
          throw new ComputeControlError({
            kind: "no_capacity",
            status: 503,
            message: "no host can take it now",
          });
        },
      },
      sandboxId: "box",
      enrollmentId: "agent",
      resolveConnection: async () => {
        connections += 1;
        return null;
      },
      probe: async () => true,
      readyTimeoutMs: 60_000,
    });
    const refused = await gate.recover().catch((error: unknown) => error);
    // The turn parks as waiting for room on this kind; "unavailable" would
    // read as an agent that does not answer.
    expect((refused as ComputeControlError).kind).toBe("no_capacity");
    expect(wakes).toBe(1);
    expect(connections).toBe(0);
  });

  test("a full fleet refusing to wake a box created large says so, so its turn waits in the large line", async () => {
    const refusal = () =>
      new ComputeControlError({ kind: "no_capacity", status: 503, message: "no host has room" });
    const wakeOf = (sandboxSize?: "standard" | "large") =>
      new ComputeWakeGate({
        control: {
          wake: async () => {
            throw refusal();
          },
        },
        sandboxId: "box",
        enrollmentId: "agent",
        ...(sandboxSize ? { sandboxSize } : {}),
        resolveConnection: async () => null,
        probe: async () => true,
        readyTimeoutMs: 100,
      }).wake();
    const large = await wakeOf("large").catch((error: unknown) => error);
    expect(large).toBeInstanceOf(ComputeControlError);
    expect((large as ComputeControlError).refusedSize).toBe("large");
    // A standard box (and a large session's box that fell back to standard)
    // was refused by the standard fleet.
    for (const size of ["standard", undefined] as const) {
      const standard = await wakeOf(size).catch((error: unknown) => error);
      expect((standard as ComputeControlError).refusedSize).toBeUndefined();
    }
  });

  test("an operation waits for a recovery under way however long it takes, and never gets the connection it retires", async () => {
    let current = "hung";
    let wakes = 0;
    const gate = new ComputeWakeGate({
      control: {
        wake: async () => {
          wakes += 1;
          return { waited_us: 10, generation: 1, host: "h1" };
        },
      },
      sandboxId: "box",
      enrollmentId: "agent",
      resolveConnection: async () =>
        ({ workspaceId: WORKSPACE, connectionInstanceId: current }) as ComputeAgentConnection,
      probe: async (connection) => connection.connectionInstanceId !== "hung",
      readyTimeoutMs: 200,
    });
    let settled = false;
    void gate.recoverUnresponsiveOnce(async () => {
      // Outlasts the ready bound, then restarts the box: its agent comes back
      // on a new connection.
      await Bun.sleep(600);
      gate.retire("hung");
      current = "new";
      settled = true;
      return "restarted";
    });
    const admitted = await gate.admit();
    expect(settled).toBe(true);
    expect(admitted.connectionInstanceId).toBe("new");
    // The recovery owns waking the box: the waiting operation woke nothing.
    expect(wakes).toBe(0);
  }, 10_000);

  test("after an unclear restart failure, the connection is used again only once its agent answers after a grace", async () => {
    let clock = 0;
    let answers = false;
    const gate = new ComputeWakeGate({
      control: { wake: async () => ({ waited_us: 10, generation: 1, host: "h1" }) },
      sandboxId: "box",
      enrollmentId: "agent",
      resolveConnection: async () =>
        ({ workspaceId: WORKSPACE, connectionInstanceId: "same" }) as ComputeAgentConnection,
      probe: async () => answers,
      readyTimeoutMs: 120_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    const retirement = gate.retire("same");
    gate.verifyBeforeUse(retirement, 30_000);
    // The restart was not made after all: the same agent answers. It is not
    // used until the grace passed, within which a restart made ends it.
    answers = true;
    const admitted = await gate.admit();
    expect(admitted.connectionInstanceId).toBe("same");
    expect(clock).toBeGreaterThanOrEqual(30_000);
    expect(gate.retiredInstance()).toBeNull();
    // A connection whose agent never answers is never used again.
    answers = false;
    clock = 0;
    gate.verifyBeforeUse(gate.retire("same"), 30_000);
    const refused = await gate.admit().then(
      (connection) => connection,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(SelfhostedControlError);
  }, 10_000);

  test("a wake already in flight is not sent again", async () => {
    let clock = 0;
    let calls = 0;
    let finish: () => void = () => {};
    const gate = new ComputeWakeGate({
      control: {
        wake: async () => {
          calls += 1;
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
          return { waited_us: 10, generation: 1, host: "h1" };
        },
      },
      sandboxId: "box",
      enrollmentId: "agent",
      resolveConnection: async () => null,
      probe: async () => false,
      readyTimeoutMs: 1_000,
      now: () => clock,
    });
    const first = gate.wake();
    // Past the throttle interval while the first wake is still in flight.
    clock += 60_000;
    const second = gate.wake();
    expect(calls).toBe(1);
    finish();
    await Promise.all([first, second]);
    expect(calls).toBe(1);
  }, 10_000);

  test("a recovery that joins a wake in flight gets its deleted-sandbox error", async () => {
    let fail!: () => void;
    const gate = new ComputeWakeGate({
      control: {
        wake: async () => {
          await new Promise<void>((resolve) => {
            fail = resolve;
          });
          throw new ComputeControlError({ kind: "not_found", status: 404, message: "gone" });
        },
      },
      sandboxId: "box",
      enrollmentId: "agent",
      resolveConnection: async () => null,
      probe: async () => false,
      readyTimeoutMs: 5_000,
    });
    const first = gate.wake().then(
      () => undefined,
      (error: unknown) => error,
    );
    const joined = gate.recover().then(
      () => undefined,
      (error: unknown) => error,
    );
    fail();
    expect(await first).toBeInstanceOf(SandboxExactResumeInstanceUnavailableError);
    expect(await joined).toBeInstanceOf(SandboxExactResumeInstanceUnavailableError);
  }, 10_000);

  test("concurrent admissions share one ping of a failed restart's connection", async () => {
    let pings = 0;
    const gate = new ComputeWakeGate({
      control: { wake: async () => ({ waited_us: 10, generation: 1, host: "h1" }) },
      sandboxId: "box",
      enrollmentId: "agent",
      resolveConnection: async () =>
        ({ workspaceId: WORKSPACE, connectionInstanceId: "same" }) as ComputeAgentConnection,
      probe: async () => {
        pings += 1;
        await Bun.sleep(50);
        return true;
      },
      readyTimeoutMs: 2_000,
    });
    gate.verifyBeforeUse(gate.retire("same"));
    const admitted = await Promise.all([gate.admit(), gate.admit(), gate.admit()]);
    expect(admitted.map((connection) => connection.connectionInstanceId)).toEqual([
      "same",
      "same",
      "same",
    ]);
    expect(pings).toBe(1);
  }, 10_000);

  test("a request to a connection a restart ended is never sent there", async () => {
    let sends = 0;
    const gate = new ComputeWakeGate({
      control: { wake: async () => ({ waited_us: 10, generation: 1, host: "h1" }) },
      sandboxId: "box",
      enrollmentId: "agent",
      resolveConnection: async () =>
        ({ workspaceId: WORKSPACE, connectionInstanceId: "ended" }) as ComputeAgentConnection,
      probe: async () => false,
      readyTimeoutMs: 2_000,
    });
    const retirement = gate.retire("ended");
    const waking = new ComputeWakingControlRpc(
      {
        request: async (_subject, req) => {
          sends += 1;
          return offlineControlResponse(req.requestId, true);
        },
      },
      gate,
      "agent",
    );
    const subject = `agent.${WORKSPACE}.agent.connection.ended.rpc`;
    // While the restart call is under way, a ping is a transient blip (the
    // agent may yet be kept), and a start is admitted again elsewhere.
    const pending = await waking.request(subject, pingRequestFor(), { timeoutMs: 1_000 });
    expect(pending.error?.detail?.[NEVER_SENT_DETAIL_KEY]).toBe("1");
    expect(pending.error?.detail?.[CONNECTION_REPLACED_DETAIL_KEY]).toBeUndefined();
    const start = ControlRequest.fromPartial({
      requestId: crypto.randomUUID(),
      op: { $case: "opStart", opStart: { opId: "call:1" } },
    });
    const startPending = await waking.request(subject, start, { timeoutMs: 1_000 });
    expect(startPending.error?.detail?.[CONNECTION_REPLACED_DETAIL_KEY]).toBe("1");
    expect(sends).toBe(0);
    // Once the restart was made, the agent is gone.
    gate.markRestarted(retirement);
    const answer = await waking.request(subject, pingRequestFor(), { timeoutMs: 1_000 });
    expect(answer.error?.code).toBe(ErrorCode.ERROR_CODE_AGENT_OFFLINE);
    // Answered as a replaced connection that never received it, so the
    // session admits the operation again on the new agent.
    expect(answer.error?.detail?.[CONNECTION_REPLACED_DETAIL_KEY]).toBe("1");
    expect(answer.error?.detail?.[NEVER_SENT_DETAIL_KEY]).toBe("1");
    expect(sends).toBe(0);
    // A look-alike connection id is not the ended connection.
    const other = `agent.${WORKSPACE}.agent.connection.ended-not.rpc`;
    await waking.request(other, pingRequestFor(), { timeoutMs: 1_000 });
    expect(sends).toBeGreaterThan(0);
  }, 10_000);

  test("after a failed restart, only requests that start something are withheld from its connection", async () => {
    let clock = 0;
    const sent: string[] = [];
    const gate = new ComputeWakeGate({
      control: { wake: async () => ({ waited_us: 10, generation: 1, host: "h1" }) },
      sandboxId: "box",
      enrollmentId: "agent",
      resolveConnection: async () =>
        ({ workspaceId: WORKSPACE, connectionInstanceId: "refused" }) as ComputeAgentConnection,
      probe: async () => true,
      readyTimeoutMs: 2_000,
      now: () => clock,
    });
    gate.verifyBeforeUse(gate.retire("refused"), 60_000);
    const waking = new ComputeWakingControlRpc(
      {
        request: async (_subject, req) => {
          sent.push(req.op?.$case ?? "");
          return { requestId: req.requestId, error: undefined, result: undefined };
        },
      },
      gate,
      "agent",
    );
    const subject = `agent.${WORKSPACE}.agent.connection.refused.rpc`;
    const cancel = ControlRequest.fromPartial({
      requestId: crypto.randomUUID(),
      op: { $case: "opCancel", opCancel: { opId: "call:0" } },
    });
    const start = ControlRequest.fromPartial({
      requestId: crypto.randomUUID(),
      op: { $case: "opStart", opStart: { opId: "call:1" } },
    });
    expect((await waking.request(subject, pingRequestFor(), { timeoutMs: 1_000 })).error).toBe(
      undefined,
    );
    expect((await waking.request(subject, cancel, { timeoutMs: 1_000 })).error).toBe(undefined);
    const withheld = await waking.request(subject, start, { timeoutMs: 1_000 });
    expect(withheld.error?.detail?.[CONNECTION_REPLACED_DETAIL_KEY]).toBe("1");
    expect(sent).toEqual(["ping", "opCancel"]);
    // Once an admission's ping lets the connection back in, starts reach it.
    clock += 60_000;
    expect((await gate.admit()).connectionInstanceId).toBe("refused");
    expect((await waking.request(subject, start, { timeoutMs: 1_000 })).error).toBe(undefined);
  }, 10_000);
});

function pingRequestFor(): ControlRequest {
  return ControlRequest.fromPartial({
    requestId: crypto.randomUUID(),
    op: { $case: "ping", ping: { nonce: "0" } },
  });
}
