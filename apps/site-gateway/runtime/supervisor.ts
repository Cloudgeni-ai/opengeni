/**
 * Self-hosted app runtime supervisor (docs/self-hosted-app-runtime.md): PID 1
 * of the gateway and runner pods. It runs workerd and restarts it at once
 * when it exits or stops answering.
 *
 * Open-source workerd runs every request on one thread and does not enforce
 * a loaded isolate's CPU limit (Cloudflare's edge does). App code that never
 * yields, or a query that never ends, would hold the process until killed.
 * A Kubernetes liveness probe alone would restart it with growing back-off
 * (up to minutes); the supervisor kills a stalled workerd and starts it
 * again within a second, so one app's runaway code costs other apps only
 * the runs in flight.
 *
 * Settings (environment):
 * - APP_RUNTIME_MODE: `gateway` or `runner`.
 * - APP_RUNTIME_CONFIG_DIR: the directory holding gateway.capnp, runner.capnp
 *   and their bundles (default /opt/opengeni-app-runtime).
 * - WORKERD_BIN: the workerd binary (default /usr/local/bin/workerd).
 * - Gateway: APP_RUNTIME_DATA_DIR (default /data) holds the Site databases;
 *   APP_SERVER_RUNNER_ADDRESS (`host:port`) turns on app server code.
 * - Runner: GATEWAY_ADDRESS (`host:port`, required); GATEWAY_HOST, the
 *   gateway's cluster-local name its relay requires (default GATEWAY_ADDRESS).
 *   APP_RUNTIME_ISOLATION=userNamespace makes the runner refuse to start
 *   unless the pod runs in a user namespace (Kubernetes drops `hostUsers:
 *   false` silently on clusters that don't support it).
 * - APP_RUNTIME_STALL_MS: how long workerd may not answer before it is
 *   restarted (default 30000 for the gateway, 7000 for the runner: app code
 *   may use 5 s of CPU).
 * - APP_RUNTIME_HEALTH_PORT: the supervisor's own probe port (default 9090):
 *   `/livez` while the supervisor runs, `/readyz` while workerd answers.
 * - APP_RUNTIME_MEMORY_LIMIT_BYTES: the container's memory limit (the chart
 *   passes `limits.memory`). Open-source workerd never unloads an isolate it
 *   loaded, so a runner that has run many app versions keeps growing; past
 *   45% of the limit, or within 15% of the limit of the writable-memory cap below, the
 *   supervisor stops it taking new runs (the gateway retries them), gives
 *   the runs in progress up to 3 s, and restarts workerd, before the kernel
 *   kills the whole container or ordinary code hits the cap.
 *   It also caps workerd's writable memory (RLIMIT_DATA) at what it uses
 *   once started plus 55% of the limit (the rest holds workerd's own code,
 *   the supervisor and what workerd reserved at start, all charged to the
 *   same limit): V8 caps each isolate's heap, but not
 *   ArrayBuffers, and a container past its limit is killed whole (the
 *   supervisor too) and restarted by Kubernetes with growing back-off. With
 *   the cap, code that allocates too much gets "Array buffer allocation
 *   failed", or at worst workerd stops and is restarted at once.
 *   The runner takes no runs until the supervisor has set that cap (its
 *   control key, below).
 *   gVisor accepts the cap but applies it to brk only, not to the mmap'd
 *   memory V8 gives ArrayBuffers, so there a large buffer took the container
 *   past its limit and the whole pod was killed. The supervisor tests once
 *   at start whether the kernel enforces the cap (`dataLimitEnforced`); where
 *   it doesn't, or the cap can't be set, it reads workerd's memory every
 *   20 ms and kills it at once (no drain) when its writable memory passes
 *   the cap or its resident memory grows by more than the same budget
 *   (`workerd_memory_exceeded`). Where the kernel enforces the cap
 *   (ordinary Linux, the default user namespace), nothing changes.
 *
 * Runner control: the supervisor gives each workerd it starts a new random
 * key (APP_RUNNER_CONTROL_KEY) and calls `/_control/arm` once the memory cap
 * is on and `/_control/drain` before a memory restart (src/runner.ts).
 *
 * Stopping (SIGTERM): the runner first waits up to 35 s for its runs in
 * progress (it reports them on /healthz); the gateway stops at once. workerd
 * then gets 3 s before SIGKILL.
 */

import { dlopen, FFIType, ptr } from "bun:ffi";
import { readFileSync } from "node:fs";

export type SupervisorOptions = {
  command: string[];
  env?: Record<string, string | undefined>;
  /** workerd's own port and a cheap path it answers on its one thread. */
  probeUrl: string;
  stallMs: number;
  probeIntervalMs?: number;
  healthPort?: number;
  /** On stop and before a memory restart, how long to wait for runs in progress. */
  drainMs?: number;
  /** Before a memory restart, how long to wait for runs in progress (default `drainMs`). */
  recycleDrainMs?: number;
  /** After the drain, how long workerd gets after the stop signal before SIGKILL. */
  killAfterMs?: number;
  /** Restart workerd once its resident memory passes this many bytes. */
  recycleAtBytes?: number;
  /** workerd's resident memory in bytes (default: /proc/<pid>/status). */
  readRssBytes?: (pid: number) => number | null;
  /** workerd's writable memory (VmData) in bytes (default: /proc/<pid>/status). */
  readDataBytes?: (pid: number) => number | null;
  /** Once workerd answers, cap its writable memory at what it uses then plus this many bytes. */
  dataBudgetBytes?: number;
  /** Restart before less than this much writable memory is left under the cap (default 64 MiB). */
  dataHeadroomBytes?: number;
  /** Applies that cap; returns the limit set, or null (default: `limitDataMemory`). */
  limitData?: (pid: number, budgetBytes: number) => number | null;
  /** Whether the kernel enforces that cap (default: `dataLimitEnforced()`, tested once). */
  dataLimitEnforced?: boolean;
  /** Where it doesn't, how often to read workerd's memory and kill it past the cap (default 20 ms). */
  guardIntervalMs?: number;
  /**
   * The runner's control URL (`…/_control`): each workerd gets a new key in
   * APP_RUNNER_CONTROL_KEY, takes runs only once armed, and is drained
   * before a memory restart.
   */
  controlUrl?: string;
  log?: (event: Record<string, unknown>) => void;
};

export type Supervisor = {
  readonly restarts: number;
  readonly ready: boolean;
  readonly healthPort: number;
  stop(signal?: NodeJS.Signals): Promise<void>;
};

const MAX_BACKOFF_MS = 5_000;

/** How often the supervisor reads workerd's memory. */
const MEMORY_CHECK_MS = 250;

/** The header that carries the control key (src/runner.ts `RUNNER_CONTROL_KEY_HEADER`). */
const CONTROL_KEY_HEADER = "x-opengeni-runner-control";

const STATUS_FIELDS = {
  VmRSS: /^VmRSS:\s+(\d+)\s+kB$/mu,
  VmData: /^VmData:\s+(\d+)\s+kB$/mu,
} as const;

function statusField(status: string | null, field: keyof typeof STATUS_FIELDS): number | null {
  const match = status === null ? null : STATUS_FIELDS[field].exec(status);
  return match ? Number(match[1]) * 1024 : null;
}

function procStatus(pid: number): string | null {
  try {
    return readFileSync(`/proc/${pid}/status`, "utf8");
  } catch {
    return null;
  }
}

/** VmRSS of a process, from /proc; null when it can't be read. */
export const procRssBytes = (pid: number) => statusField(procStatus(pid), "VmRSS");

/** VmData of a process, from /proc; null when it can't be read. */
export const procDataBytes = (pid: number) => statusField(procStatus(pid), "VmData");

/**
 * VmRSS and VmData from one /proc read, for the guard's 20 ms tick. (gVisor's
 * statm, cheaper still, reports only size and resident.)
 */
export function procMemoryBytes(pid: number): { rss: number | null; data: number | null } {
  const status = procStatus(pid);
  return { rss: statusField(status, "VmRSS"), data: statusField(status, "VmData") };
}

const RLIMIT_DATA = 2;
const GIB = 1024 * 1024 * 1024;

/**
 * Caps a process's writable private memory (RLIMIT_DATA, soft and hard) at
 * its current VmData plus `budgetBytes`, with prlimit(2). Its current VmData
 * is mostly address space reserved and never touched, so the cap bounds
 * what it can still take, not what it holds. Same user, so no capability
 * is needed. Returns the limit, or null when it couldn't be set.
 */
export function limitDataMemory(pid: number, budgetBytes: number): number | null {
  try {
    const match = /^VmData:\s+(\d+)\s+kB$/mu.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    if (!match) return null;
    const limit = Number(match[1]) * 1024 + Math.floor(budgetBytes);
    const libc = dlopen("libc.so.6", {
      prlimit: {
        args: [FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
    });
    try {
      const value = new BigUint64Array([BigInt(limit), BigInt(limit)]);
      return libc.symbols.prlimit(pid, RLIMIT_DATA, ptr(value), null) === 0 ? limit : null;
    } finally {
      libc.close();
    }
  } catch {
    return null;
  }
}

/**
 * Whether this kernel refuses private writable memory past RLIMIT_DATA, as
 * Linux does for mmap, mprotect and brk. gVisor checks it in brk only, so
 * there the cap above does not stop an ArrayBuffer. Tests it on this
 * process: maps 1 GiB it never touches, which must succeed, then lowers its
 * own soft limit to what it uses plus 256 MiB (room for anything another
 * thread allocates meanwhile), maps 1 GiB again, which must fail, and
 * restores the limit. False when it can't tell.
 */
export function dataLimitEnforced(): boolean {
  try {
    const used = procDataBytes(process.pid);
    if (used === null) return false;
    const libc = dlopen("libc.so.6", {
      prlimit: {
        args: [FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
      mmap: {
        args: [FFIType.u64, FFIType.u64, FFIType.i32, FFIType.i32, FFIType.i32, FFIType.i64],
        returns: FFIType.i64,
      },
      munmap: { args: [FFIType.u64, FFIType.u64], returns: FFIType.i32 },
    });
    try {
      // PROT_READ | PROT_WRITE; MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE.
      const map = () => {
        const address = libc.symbols.mmap(0, GIB, 0x3, 0x4022, -1, 0);
        if (Number(address) === -1) return false;
        libc.symbols.munmap(address, GIB);
        return true;
      };
      if (!map()) return false;
      const old = new BigUint64Array(2);
      if (libc.symbols.prlimit(0, RLIMIT_DATA, null, ptr(old)) !== 0) return false;
      const soft = BigInt(used + GIB / 4);
      const lowered = new BigUint64Array([soft < old[0]! ? soft : old[0]!, old[1]!]);
      if (libc.symbols.prlimit(0, RLIMIT_DATA, ptr(lowered), null) !== 0) return false;
      let mapped: boolean;
      try {
        mapped = map();
      } finally {
        libc.symbols.prlimit(0, RLIMIT_DATA, ptr(old), null);
      }
      return !mapped;
    } finally {
      libc.close();
    }
  } catch {
    return false;
  }
}

/** The runs in progress a probe answer reports (`{ active }`), or null for none reported. */
function activeRuns(body: string): number | null {
  try {
    const value = (JSON.parse(body) as { active?: unknown }).active;
    return typeof value === "number" ? value : null;
  } catch {
    return null;
  }
}

/**
 * Whether a /proc/self/uid_map describes a user namespace that keeps the pod
 * off the node's own users: no range may map onto host root, and the ranges
 * may not cover every id (the identity map of the host's own namespace).
 */
export function inUserNamespace(uidMap: string): boolean {
  let mapped = 0;
  for (const line of uidMap.split("\n")) {
    const fields = line.trim().split(/\s+/u);
    if (fields.length !== 3) continue;
    const outside = Number(fields[1]);
    const length = Number(fields[2]);
    if (!Number.isFinite(outside) || !Number.isFinite(length)) return false;
    if (outside === 0) return false;
    mapped += length;
  }
  return mapped > 0 && mapped < 4_294_967_295;
}

export const USER_NAMESPACE_MISSING =
  "app server code is set to run in a user namespace (appRuntime.serverCode.isolation: " +
  "userNamespace), but this pod is not in one, so the runner will not start. User namespaces " +
  "need Kubernetes 1.33+ with containerd 2 or CRI-O on a kernel with idmapped mounts (for " +
  "example Ubuntu 24.04 nodes). Otherwise set appRuntime.serverCode.runtimeClassName to a " +
  "sandboxed runtime such as gvisor or kata, or set isolation: none only if everyone who can " +
  "write apps is trusted. See docs/self-hosted-app-runtime.md.";

export function startSupervisor(options: SupervisorOptions): Supervisor {
  const log = options.log ?? ((event) => console.error(JSON.stringify(event)));
  const interval = options.probeIntervalMs ?? 1_000;
  const drainMs = options.drainMs ?? 0;
  const recycleDrainMs = options.recycleDrainMs ?? drainMs;
  const dataHeadroom = options.dataHeadroomBytes ?? 64 * 1024 * 1024;
  const killAfterMs = options.killAfterMs ?? 3_000;
  const readRss = options.readRssBytes ?? procRssBytes;
  const readData = options.readDataBytes ?? procDataBytes;
  const readMemory =
    options.readRssBytes || options.readDataBytes
      ? (pid: number) => ({ rss: readRss(pid), data: readData(pid) })
      : procMemoryBytes;
  const limitData = options.limitData ?? limitDataMemory;
  const guardInterval = options.guardIntervalMs ?? 20;
  const enforced = options.dataBudgetBytes
    ? (options.dataLimitEnforced ?? dataLimitEnforced())
    : true;
  if (!enforced) log({ event: "workerd_data_limit_unenforced", guardIntervalMs: guardInterval });
  let child: ReturnType<typeof Bun.spawn> | null = null;
  let stopping = false;
  let restarts = 0;
  let failures = 0;
  let lastAnswer = Date.now();
  let ready = false;
  let probing = false;
  let startedAt = Date.now();
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  /** Runs in progress at the last probe; null when workerd doesn't report them. */
  let active: number | null = null;
  /** Since when a memory restart has waited for runs in progress. */
  let recyclingSince: number | null = null;
  /** The workerd process whose writable memory is capped. */
  let limitedPid: number | null = null;
  /** That cap, in bytes; null when it couldn't be set. */
  let dataLimit: number | null = null;
  /**
   * Where the kernel doesn't hold that cap: the resident memory past which
   * the guard kills workerd at once (resident at cap time plus the budget).
   */
  let rssLimit: number | null = null;
  /** Whether the guard watches the current workerd (the cap isn't held). */
  let guarded = false;
  let guardTimer: ReturnType<typeof setInterval> | undefined;
  /** The current workerd's control key, and whether it has been armed. */
  let controlKey = "";
  let armed = false;

  const control = async (action: "arm" | "drain") => {
    if (!options.controlUrl) return true;
    try {
      const response = await fetch(`${options.controlUrl}/${action}`, {
        method: "POST",
        headers: { [CONTROL_KEY_HEADER]: controlKey },
        signal: AbortSignal.timeout(2_000),
      });
      await response.arrayBuffer();
      return response.ok;
    } catch {
      return false;
    }
  };

  const spawn = () => {
    startedAt = Date.now();
    lastAnswer = startedAt;
    ready = false;
    active = null;
    recyclingSince = null;
    dataLimit = null;
    rssLimit = null;
    guarded = false;
    armed = !options.controlUrl;
    controlKey = options.controlUrl
      ? `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "")
      : "";
    const current = Bun.spawn(options.command, {
      env: {
        ...process.env,
        ...options.env,
        ...(controlKey ? { APP_RUNNER_CONTROL_KEY: controlKey } : {}),
      },
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    });
    child = current;
    // Probe often until workerd first answers: it is ready sooner after a
    // restart, and its memory cap is on before the first run can arrive.
    const starting = setInterval(() => {
      if (ready || stopping || child !== current) clearInterval(starting);
      else void probe();
    }, 50);
    void current.exited.then((code) => {
      if (child !== current) return;
      child = null;
      ready = false;
      if (stopping) return;
      // Healthy for a minute: start again at once; crashing in a loop: back off.
      failures = Date.now() - startedAt > 60_000 ? 0 : failures + 1;
      const delay = failures <= 1 ? 0 : Math.min(MAX_BACKOFF_MS, 250 * 2 ** (failures - 2));
      log({ event: "workerd_exited", code, restartInMs: delay });
      restartTimer = setTimeout(() => {
        if (stopping) return;
        restarts += 1;
        spawn();
      }, delay);
    });
  };

  /**
   * Where the kernel doesn't hold the cap (gVisor): past it, kill workerd at
   * once. A drain would let code that allocates quickly take the container
   * past its limit first, and then the whole pod is killed.
   */
  const guard = () => {
    const current = child;
    if (!current || stopping || !guarded || limitedPid !== current.pid) return;
    // Writable memory and resident memory are checked independently: either
    // can be unreadable without the other.
    const memory = readMemory(current.pid);
    const rss = rssLimit === null ? null : memory.rss;
    const data = dataLimit === null ? null : memory.data;
    const over =
      (rss !== null && rssLimit !== null && rss > rssLimit) ||
      (data !== null && dataLimit !== null && data > dataLimit);
    if (!over) return;
    log({
      event: "workerd_memory_exceeded",
      pid: current.pid,
      rssBytes: rss,
      dataBytes: data,
      rssLimitBytes: rssLimit,
      dataLimitBytes: dataLimit,
    });
    guarded = false;
    ready = false;
    // Not a crash loop: start again at once.
    failures = 0;
    current.kill("SIGKILL");
  };

  /**
   * Past the resident threshold, or near the writable-memory cap: stop new
   * runs (the gateway retries them) and mark a restart, which the probe
   * makes once the runs in progress end or `recycleDrainMs` passes. Runs
   * every 250 ms as well as on each probe: a burst of new app versions can
   * cross both thresholds within a second.
   */
  const checkMemory = async () => {
    const current = child;
    if (!current || stopping || !options.recycleAtBytes || recyclingSince !== null) return;
    const rss = readRss(current.pid);
    const data = dataLimit === null ? null : readData(current.pid);
    const nearCap = dataLimit !== null && data !== null && data > dataLimit - dataHeadroom;
    if (!((rss !== null && rss > options.recycleAtBytes) || nearCap)) return;
    recyclingSince = Date.now();
    ready = false;
    log({
      event: "workerd_memory_high",
      rssBytes: rss,
      dataBytes: data,
      recycleAtBytes: options.recycleAtBytes,
      dataLimitBytes: dataLimit,
    });
    if (!(await control("drain"))) log({ event: "workerd_drain_failed", pid: current.pid });
  };

  const probe = async () => {
    if (probing || stopping || !child) return;
    probing = true;
    try {
      const response = await fetch(options.probeUrl, {
        signal: AbortSignal.timeout(Math.min(interval, 2_000)),
        headers: { "user-agent": "opengeni-app-runtime-supervisor" },
      });
      const body = await response.text();
      lastAnswer = Date.now();
      active = activeRuns(body);
      const current = child;
      if (current && options.dataBudgetBytes && limitedPid !== current.pid) {
        limitedPid = current.pid;
        const limit = limitData(current.pid, options.dataBudgetBytes);
        dataLimit = limit;
        log(
          limit === null
            ? { event: "workerd_data_limit_failed", pid: current.pid }
            : { event: "workerd_data_limited", pid: current.pid, limitBytes: limit },
        );
        if (limit === null || !enforced) {
          const rss = readRss(current.pid);
          rssLimit = rss === null ? null : rss + options.dataBudgetBytes;
          guarded = true;
          if (rssLimit === null || dataLimit === null) {
            log({
              event: "workerd_memory_guard_degraded",
              pid: current.pid,
              watchesResident: rssLimit !== null,
              watchesWritable: dataLimit !== null,
            });
          }
          guardTimer ??= setInterval(guard, guardInterval);
        }
      }
      // Takes runs only from here on, with its memory capped.
      if (current && !armed && recyclingSince === null) {
        const ok = await control("arm");
        if (child === current) armed = ok;
        if (!ok) log({ event: "workerd_arm_failed", pid: current.pid });
      }
      await checkMemory();
      if (
        current &&
        recyclingSince !== null &&
        (!active || Date.now() - recyclingSince >= recycleDrainMs)
      ) {
        log({ event: "workerd_memory_restart", active, waitedMs: Date.now() - recyclingSince });
        failures = 0;
        recyclingSince = null;
        current.kill("SIGKILL");
      }
      // Unready while a memory restart waits; the runner itself already
      // turns new runs away (drain), before Kubernetes takes it out of the Service.
      ready = response.status < 500 && armed && recyclingSince === null && child === current;
    } catch {
      ready = false;
      const current = child;
      if (current && Date.now() - lastAnswer > options.stallMs) {
        log({ event: "workerd_stalled", silentForMs: Date.now() - lastAnswer, pid: current.pid });
        // The exit handler starts it again; a stall is not a crash loop.
        failures = 0;
        current.kill("SIGKILL");
      }
    } finally {
      probing = false;
    }
  };

  const probeTimer = setInterval(() => void probe(), interval);
  const memoryTimer = options.recycleAtBytes
    ? setInterval(() => void checkMemory(), MEMORY_CHECK_MS)
    : undefined;
  const server = Bun.serve({
    port: options.healthPort ?? 9090,
    hostname: "0.0.0.0",
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/livez") return new Response("ok\n");
      if (path === "/readyz")
        return new Response(ready ? "ok\n" : "workerd is not answering\n", {
          status: ready ? 200 : 503,
        });
      return new Response("not found\n", { status: 404 });
    },
  });
  spawn();

  return {
    get restarts() {
      return restarts;
    },
    get ready() {
      return ready;
    },
    get healthPort() {
      return server.port ?? 0;
    },
    async stop(signal: NodeJS.Signals = "SIGTERM") {
      stopping = true;
      ready = false;
      clearInterval(probeTimer);
      clearInterval(memoryTimer);
      clearInterval(guardTimer);
      if (restartTimer !== undefined) clearTimeout(restartTimer);
      const current = child;
      if (current) {
        // Let the runs in progress finish; Kubernetes already took the pod out of the Service.
        // The last probe may be up to a second old: ask afresh before deciding.
        if (signal !== "SIGKILL" && drainMs > 0) {
          try {
            const response = await fetch(options.probeUrl, { signal: AbortSignal.timeout(2_000) });
            active = activeRuns(await response.text());
          } catch {
            // Not answering: nothing to wait for.
          }
        }
        const drainUntil = Date.now() + drainMs;
        const draining = () =>
          signal !== "SIGKILL" && Boolean(active) && Date.now() < drainUntil && child === current;
        while (draining()) {
          await Bun.sleep(Math.min(interval, 250));
          try {
            const response = await fetch(options.probeUrl, { signal: AbortSignal.timeout(2_000) });
            active = activeRuns(await response.text());
          } catch {
            break;
          }
        }
        current.kill(signal);
        const killer = setTimeout(() => current.kill("SIGKILL"), killAfterMs);
        await current.exited;
        clearTimeout(killer);
      }
      await server.stop(true);
    },
  };
}

/** The workerd command line and probe for this pod, from its environment. */
export function supervisorOptionsFromEnv(
  env: Record<string, string | undefined>,
  readUidMap: () => string = () => readFileSync("/proc/self/uid_map", "utf8"),
): SupervisorOptions {
  const mode = env.APP_RUNTIME_MODE;
  const dir = env.APP_RUNTIME_CONFIG_DIR || "/opt/opengeni-app-runtime";
  const workerd = env.WORKERD_BIN || "/usr/local/bin/workerd";
  const address = (name: string, value: string | undefined) => {
    if (!value || !/^[A-Za-z0-9.-]+:\d{1,5}$/u.test(value))
      throw new Error(`${name} must be host:port`);
    return value;
  };
  const stall = (fallback: number) => {
    const value = Number(env.APP_RUNTIME_STALL_MS || fallback);
    if (!Number.isInteger(value) || value < 2_000)
      throw new Error("APP_RUNTIME_STALL_MS must be a whole number of at least 2000");
    return value;
  };
  const healthPort = Number(env.APP_RUNTIME_HEALTH_PORT || 9090);
  const memoryLimit = Number(env.APP_RUNTIME_MEMORY_LIMIT_BYTES || 0);
  const limited = Number.isFinite(memoryLimit) && memoryLimit > 0;
  const recycleAtBytes = limited ? Math.floor(memoryLimit * 0.45) : undefined;
  const dataBudgetBytes = limited ? Math.floor(memoryLimit * 0.55) : undefined;
  if (mode === "gateway") {
    const runner = env.APP_SERVER_RUNNER_ADDRESS
      ? address("APP_SERVER_RUNNER_ADDRESS", env.APP_SERVER_RUNNER_ADDRESS)
      : null;
    return {
      command: [
        workerd,
        "serve",
        "--experimental",
        `--directory-path=do-storage=${env.APP_RUNTIME_DATA_DIR || "/data"}`,
        ...(runner ? [`--external-addr=runner=${runner}`] : []),
        `${dir}/${runner ? "gateway-runner.capnp" : "gateway.capnp"}`,
      ],
      // Any answer means the thread is free; the gateway serves no Site on loopback.
      probeUrl: "http://127.0.0.1:8080/_og/health",
      stallMs: stall(30_000),
      healthPort,
      // Site SQL writes are durable once acknowledged; WebSockets reconnect.
      drainMs: 0,
      killAfterMs: 3_000,
    };
  }
  if (mode === "runner") {
    const gateway = address("GATEWAY_ADDRESS", env.GATEWAY_ADDRESS);
    if (env.APP_RUNTIME_ISOLATION === "userNamespace" && !inUserNamespace(readUidMap()))
      throw new Error(USER_NAMESPACE_MISSING);
    return {
      command: [
        workerd,
        "serve",
        "--experimental",
        `--external-addr=gateway=${gateway}`,
        `${dir}/runner.capnp`,
      ],
      env: { GATEWAY_HOST: env.GATEWAY_HOST || gateway },
      probeUrl: "http://127.0.0.1:8081/healthz",
      controlUrl: "http://127.0.0.1:8081/_control",
      stallMs: stall(7_000),
      healthPort,
      // A run may take up to 30 s (the API's longest timeout).
      drainMs: 35_000,
      // A memory restart is abnormal: new runs already go elsewhere or are
      // retried, so the runs in progress get a few seconds, not 35.
      recycleDrainMs: 3_000,
      killAfterMs: 3_000,
      ...(recycleAtBytes && dataBudgetBytes
        ? // Loading app versions grows writable memory faster than resident memory.
          { recycleAtBytes, dataBudgetBytes, dataHeadroomBytes: Math.floor(memoryLimit * 0.15) }
        : {}),
    };
  }
  throw new Error("APP_RUNTIME_MODE must be gateway or runner");
}

if (import.meta.main) {
  let supervisor: Supervisor;
  try {
    supervisor = startSupervisor(supervisorOptionsFromEnv(process.env));
  } catch (error) {
    console.error(`opengeni-app-runtime: ${error instanceof Error ? error.message : error}`);
    process.exit(2);
  }
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.on(signal, () => {
      void supervisor.stop(signal).then(() => process.exit(0));
    });
}
