import { closeSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { startProxyRoute, type ProxyRoute } from "./proxy";
import type { FaultServices } from "./services";
import type { Timeline } from "./timeline";

/**
 * The processes under test: real `apps/api` processes and real worker
 * processes (control and turn roles), each reaching PostgreSQL through its
 * own fault-proxy route. The harness talks to them only through their
 * environment, signals, HTTP and the database.
 */

export type ProcessKind = "api" | "control" | "turn";
export type Primary = "postgres" | "temporal";

export type ManagedProcess = {
  name: string;
  kind: ProcessKind;
  route: ProxyRoute;
  httpPort?: number;
  generation: number;
  primary: Primary;
  state: "down" | "starting" | "up" | "stopped";
  proc?: Subprocess | undefined;
  pid?: number | undefined;
  startedAt?: number;
  /** Set while the harness itself is killing or stopping the process. */
  expectingExit: boolean;
  logFile: string;
  unexpectedExits: number;
};

export type ClusterConfig = {
  repoRoot: string;
  runDir: string;
  services: FaultServices;
  taskQueue: string;
  /** Host the proxies listen on and processes connect to. */
  host: string;
  allocatePort: () => Promise<number>;
  turnLeaseMs: number;
  /** Cutover flips need Temporal reachable from every process. */
  cutover: boolean;
  /**
   * Per-workspace moves (docs/postgres-orchestrator.md §3.1): every process
   * starts with the Temporal primary and `OPENGENI_ORCHESTRATOR_DRAIN=auto`,
   * the deployment default, and listed workspaces run on Postgres.
   */
  moves?: boolean;
  /**
   * Where the MCP balancer listens and processes reach it; defaults to
   * `host`. The network-cut scenario uses the Docker network's gateway so a
   * containerized worker reaches it too.
   */
  balancerHost?: string;
  extraEnv?: Record<string, string>;
  timeline: Timeline;
};

export class Cluster {
  readonly processes = new Map<string, ManagedProcess>();
  /** Since when every process runs the default primary (null while one does not). */
  private allDefaultSinceMs: number | null = Date.now();
  private balancer?: ReturnType<typeof Bun.serve>;
  balancerPort = 0;
  private closing = false;

  constructor(readonly config: ClusterConfig) {}

  /**
   * Since when every process has run the default primary, or null while one
   * runs the other one (a cutover flip in progress).
   */
  allDefaultPrimarySince(): number | null {
    return this.allDefaultSinceMs;
  }

  private notePrimaries(): void {
    const allDefault = this.list().every((entry) => entry.primary === this.defaultPrimary);
    if (!allDefault) this.allDefaultSinceMs = null;
    else this.allDefaultSinceMs ??= Date.now();
  }

  /** The primary engine processes start with (and return to after flips). */
  get defaultPrimary(): Primary {
    return this.config.moves ? "temporal" : "postgres";
  }

  get ledgerDir(): string {
    return join(this.config.runDir, "ledger");
  }

  async add(
    name: string,
    kind: ProcessKind,
    primary: Primary = this.defaultPrimary,
  ): Promise<ManagedProcess> {
    const route = await startProxyRoute({
      name,
      listenHost: this.config.host,
      port: await this.config.allocatePort(),
      targetHost: this.config.services.pgHost,
      targetPort: this.config.services.pgPort,
    });
    const managed: ManagedProcess = {
      name,
      kind,
      route,
      ...(kind === "api" ? { httpPort: await this.config.allocatePort() } : {}),
      generation: 0,
      primary,
      state: "down",
      expectingExit: false,
      logFile: join(this.config.runDir, "logs", `${name}.log`),
      unexpectedExits: 0,
    };
    this.processes.set(name, managed);
    return managed;
  }

  list(kind?: ProcessKind): ManagedProcess[] {
    return [...this.processes.values()].filter((entry) => !kind || entry.kind === kind);
  }

  apiBase(process: ManagedProcess): string {
    return `http://${this.config.host}:${process.httpPort}`;
  }

  liveApis(): ManagedProcess[] {
    return this.list("api").filter((entry) => entry.state === "up");
  }

  databaseUrlFor(process: ManagedProcess): string {
    const url = new URL(this.config.services.runtimeUrl);
    url.hostname = this.config.host;
    url.port = String(process.route.port);
    return url.toString();
  }

  envFor(process: ManagedProcess): Record<string, string> {
    const services = this.config.services;
    const mcp = this.mcpUrl();
    const env: Record<string, string> = {
      PATH: Bun.env.PATH ?? "",
      HOME: Bun.env.HOME ?? "",
      OPENGENI_ENVIRONMENT: "test",
      OPENGENI_DATABASE_URL: this.databaseUrlFor(process),
      OPENGENI_NATS_URL: services.natsUrl,
      OPENGENI_TEMPORAL_TASK_QUEUE: this.config.taskQueue,
      OPENGENI_TEMPORAL_NAMESPACE: services.temporalNamespace,
      OPENGENI_ORCHESTRATOR: process.primary,
      OPENGENI_ORCHESTRATOR_TURN_LEASE_MS: String(this.config.turnLeaseMs),
      OPENGENI_PRODUCT_ACCESS_MODE: "local",
      OPENGENI_OPENAI_API_KEY: "test",
      OPENGENI_OPENAI_MODEL: "scripted-model",
      OPENGENI_SANDBOX_BACKEND: "none",
      OPENGENI_SANDBOX_PREPARATION_PROFILES: "none",
      OPENGENI_MCP_URL: mcp,
      OPENGENI_MCP_INTERNAL_URL: mcp,
      OPENGENI_STARTUP_DEPENDENCY_RETRY_ATTEMPTS: "1000",
      OPENGENI_STARTUP_DEPENDENCY_RETRY_MAX_DELAY_MS: "2000",
      OPENGENI_OBSERVABILITY_STRUCTURED_LOGS: "true",
      FAULT_LEDGER_DIR: this.ledgerDir,
      FAULT_PROC: process.name,
      ...(this.config.extraEnv ?? {}),
    };
    if (this.config.moves && services.temporalHost) {
      // The deployment default: the Postgres engine starts in place once a
      // workspace is listed (or the cutover marker exists).
      env.OPENGENI_TEMPORAL_HOST = services.temporalHost;
      env.OPENGENI_ORCHESTRATOR_DRAIN = "auto";
    } else if (this.config.cutover && services.temporalHost) {
      env.OPENGENI_TEMPORAL_HOST = services.temporalHost;
      env.OPENGENI_ORCHESTRATOR_DRAIN = "true";
    } else {
      env.OPENGENI_ORCHESTRATOR_DRAIN = "false";
    }
    if (process.kind === "api") {
      env.OPENGENI_API_HOST = this.config.host;
      env.OPENGENI_API_PORT = String(process.httpPort);
    } else {
      env.OPENGENI_WORKER_ROLE = process.kind;
      // The worker's API port only names the loopback MCP default.
      env.OPENGENI_API_PORT = String(this.balancerPort);
    }
    return env;
  }

  /** Opengeni's first-party MCP, through the balancer. */
  mcpUrl(): string {
    return `http://${this.config.balancerHost ?? this.config.host}:${this.balancerPort}/v1/workspaces/{workspaceId}/mcp`;
  }

  /** Start (or restart) a process; resolves once it is ready. */
  async start(
    process: ManagedProcess,
    timeoutMs = Number(globalThis.process.env.FAULT_READY_TIMEOUT_MS ?? 120_000),
  ): Promise<void> {
    if (process.state === "up" || process.state === "starting") return;
    process.generation += 1;
    process.state = "starting";
    this.notePrimaries();
    process.expectingExit = false;
    // FAULT_BUN_SMOL=1: Bun's smaller-heap mode, for runs on small machines.
    const bun = globalThis.process.env.FAULT_BUN_SMOL === "1" ? ["bun", "--smol"] : ["bun"];
    const command =
      process.kind === "api"
        ? [
            ...bun,
            "--no-env-file",
            "--preload",
            "./test/fault-injection/diagnostics-preload.ts",
            "apps/api/src/index.ts",
          ]
        : [
            ...bun,
            "--no-env-file",
            "--preload",
            "./test/fault-injection/diagnostics-preload.ts",
            "test/fault-injection/worker.ts",
          ];
    const logFd = openSync(process.logFile, "a");
    const startOffset = fileSize(process.logFile);
    const proc = Bun.spawn(command, {
      cwd: this.config.repoRoot,
      env: this.envFor(process),
      stdin: "ignore",
      stdout: logFd,
      stderr: logFd,
    });
    closeSync(logFd);
    process.proc = proc;
    process.pid = proc.pid;
    process.startedAt = Date.now();
    const generation = process.generation;
    this.config.timeline.record("process.spawn", {
      proc: process.name,
      pid: proc.pid,
      generation,
      primary: process.primary,
    });
    void proc.exited.then((code) => {
      if (process.generation !== generation) return;
      const expected = process.expectingExit || this.closing;
      process.state = "down";
      process.proc = undefined;
      this.config.timeline.record(expected ? "process.exit" : "process.crash", {
        proc: process.name,
        pid: proc.pid,
        code,
        signal: proc.signalCode,
        generation,
      });
      if (!expected) process.unexpectedExits += 1;
    });
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (process.proc !== proc) throw new Error(`${process.name} exited during startup`);
      if (await this.isReady(process, startOffset)) {
        process.state = "up";
        this.config.timeline.record("process.ready", {
          proc: process.name,
          pid: proc.pid,
          ms: Date.now() - (process.startedAt ?? Date.now()),
        });
        return;
      }
      await Bun.sleep(250);
    }
    throw new Error(`${process.name} was not ready within ${timeoutMs} ms`);
  }

  private async isReady(process: ManagedProcess, logOffset: number): Promise<boolean> {
    if (process.kind === "api") {
      const response = await fetch(`${this.apiBase(process)}/healthz`, {
        signal: AbortSignal.timeout(2_000),
      }).catch(() => null);
      return response?.ok === true;
    }
    return readFrom(process.logFile, logOffset).includes(`fault worker ${process.kind} ready`);
  }

  signal(process: ManagedProcess, signal: "SIGKILL" | "SIGSTOP" | "SIGCONT" | "SIGTERM"): void {
    if (!process.pid || !process.proc) return;
    if (signal === "SIGKILL" || signal === "SIGTERM") process.expectingExit = true;
    try {
      globalThis.process.kill(process.pid, signal);
    } catch {
      // Already gone.
    }
    if (signal === "SIGSTOP") process.state = "stopped";
    if (signal === "SIGCONT" && process.state === "stopped") process.state = "up";
  }

  async kill(process: ManagedProcess): Promise<void> {
    const proc = process.proc;
    if (!proc) return;
    if (process.state === "stopped") this.signal(process, "SIGCONT");
    this.signal(process, "SIGKILL");
    await proc.exited;
  }

  async terminate(process: ManagedProcess, graceMs = 30_000): Promise<void> {
    const proc = process.proc;
    if (!proc) return;
    if (process.state === "stopped") this.signal(process, "SIGCONT");
    this.signal(process, "SIGTERM");
    const done = await Promise.race([
      proc.exited.then(() => true),
      Bun.sleep(graceMs).then(() => false),
    ]);
    if (!done) await this.kill(process);
  }

  /**
   * An HTTP balancer over the live APIs. Workers reach Opengeni's
   * first-party MCP through it, as through a cluster service, so killing one
   * API does not cut a turn's tools.
   */
  async startBalancer(): Promise<void> {
    this.balancerPort = await this.config.allocatePort();
    this.balancer = Bun.serve({
      hostname: this.config.balancerHost ?? this.config.host,
      port: this.balancerPort,
      idleTimeout: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        const body =
          request.method === "GET" || request.method === "HEAD"
            ? undefined
            : await request.arrayBuffer();
        for (let attempt = 0; attempt < 20; attempt += 1) {
          const live = this.liveApis();
          if (live.length === 0) {
            await Bun.sleep(250);
            continue;
          }
          const target = live[Math.floor(Math.random() * live.length)]!;
          try {
            const headers = new Headers(request.headers);
            headers.delete("host");
            return await fetch(`${this.apiBase(target)}${url.pathname}${url.search}`, {
              method: request.method,
              headers,
              ...(body ? { body } : {}),
              redirect: "manual",
            });
          } catch {
            await Bun.sleep(100);
          }
        }
        return new Response("no live API", { status: 503 });
      },
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.allSettled(
      this.list().map(async (process) => {
        await this.terminate(process, 10_000);
      }),
    );
    await Promise.allSettled(this.list().map((process) => process.route.close()));
    this.balancer?.stop(true);
  }
}

function fileSize(path: string): number {
  try {
    return Bun.file(path).size;
  } catch {
    return 0;
  }
}

function readFrom(path: string, offset: number): string {
  try {
    return readFileSync(path).subarray(offset).toString("utf8");
  } catch {
    return "";
  }
}
