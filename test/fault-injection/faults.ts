import type { Cluster, ManagedProcess, Primary, ProcessKind } from "./cluster";
import type { Rng } from "./rng";
import type { Timeline } from "./timeline";

/**
 * The fault plan: a seeded list of faults with start offsets, targets and
 * durations, generated up front so a seed always yields the same plan, and
 * an executor that applies each one and undoes it.
 *
 * Fault types:
 * - `kill`: SIGKILL a process, restart it after `restartAfterMs`.
 * - `pause`: SIGSTOP a process for `durationMs` (often past the turn and
 *   session leases: a zombie whose late writes must be fenced), then SIGCONT.
 * - `listen_reset`: destroy a process's LISTEN connection (it reconnects;
 *   hints sent meanwhile are lost).
 * - `notify_drop`: silently drop NOTIFY deliveries to a process for
 *   `durationMs` (its LISTEN connection stays up).
 * - `pg_latency`: add `latencyMs` to every database round trip of one or all
 *   processes for `durationMs`.
 * - `pg_partition`: hold all database traffic of one process for
 *   `durationMs` (a network cut; connections stay open).
 * - `pg_reset`: reset every database connection of one or all processes.
 * - `pg_outage`: the database is unreachable for everyone for `durationMs`
 *   (connections reset, new ones refused).
 * - `cutover_flip`: restart one process (or all, rolling) with the other
 *   primary engine (`OPENGENI_ORCHESTRATOR`), Temporal and Postgres both
 *   running (the global drain/fence flip), through a `CutoverActuator`. With
 *   `--moves` a flip is a round trip: back to the default primary after
 *   `durationMs` (a cutover rolled back), so the deployment default holds
 *   most of the time and workspace moves can settle.
 * - `workspace_move`: move one workspace to the other engine with the
 *   operator script (docs/postgres-orchestrator.md §3.1), under load; the
 *   deployment default stays Temporal and other workspaces stay unlisted.
 *
 * `cutover_flip` and `workspace_move` are operations, not faults: they are
 * in the schedule so they race the faults and the workload. A flip restarts
 * processes (killing one that does not drain in time), so it counts as a
 * fault for leases; a move never excuses stuck work.
 */

export type FaultType =
  | "kill"
  | "pause"
  | "listen_reset"
  | "notify_drop"
  | "pg_latency"
  | "pg_partition"
  | "pg_reset"
  | "pg_outage"
  | "cutover_flip"
  | "workspace_move";

export type PlannedFault = {
  id: number;
  atMs: number;
  type: FaultType;
  /** Process name, or "*" for all. */
  target: string;
  durationMs: number;
  latencyMs?: number;
  restartAfterMs?: number;
  scope?: { kind: "global" } | { kind: "workspace"; index: number };
};

export type FaultProfile = {
  durationMs: number;
  /** Gap between fault starts. */
  gapMs: [number, number];
  weights: Partial<Record<FaultType, number>>;
  turnLeaseMs: number;
  /** The session lease TTL of the coordinator (fixed 30 s in the engine). */
  sessionLeaseMs: number;
  /** Workspaces `workspace_move` picks from. */
  movableWorkspaces?: number;
  /**
   * Calm windows: no fault starts in the last `lengthMs` of every `everyMs`,
   * so the stuck-work checker is also observed without faults.
   */
  calm?: { everyMs: number; lengthMs: number };
};

export function planFaults(
  rng: Rng,
  profile: FaultProfile,
  processes: Array<{ name: string; kind: ProcessKind }>,
): PlannedFault[] {
  const plan: PlannedFault[] = [];
  let at = rng.int(profile.gapMs[0], profile.gapMs[1]);
  let id = 1;
  const entries = Object.entries(profile.weights) as Array<[FaultType, number]>;
  const workers = processes.filter((entry) => entry.kind !== "api");
  const longestLease = Math.max(profile.turnLeaseMs, profile.sessionLeaseMs);
  while (at < profile.durationMs) {
    if (profile.calm) {
      const { everyMs, lengthMs } = profile.calm;
      if (at % everyMs >= everyMs - lengthMs) {
        at = (Math.floor(at / everyMs) + 1) * everyMs;
        continue;
      }
    }
    const type = rng.weighted(entries);
    const anyProcess = rng.pick(processes).name;
    const fault: PlannedFault = { id: id++, atMs: at, type, target: anyProcess, durationMs: 0 };
    switch (type) {
      case "kill":
        fault.restartAfterMs = rng.int(200, 8_000);
        break;
      case "pause":
        fault.target = rng.pick(processes).name;
        // Mostly past the longest lease (zombie), sometimes inside it.
        fault.durationMs = rng.chance(0.7)
          ? longestLease + rng.int(1_000, 25_000)
          : rng.int(500, profile.turnLeaseMs - 2_000);
        break;
      case "listen_reset":
        fault.target = rng.chance(0.2) ? "*" : rng.pick(processes).name;
        break;
      case "notify_drop":
        fault.target = rng.chance(0.3) ? "*" : rng.pick(workers).name;
        fault.durationMs = rng.int(5_000, 90_000);
        break;
      case "pg_latency":
        fault.target = rng.chance(0.4) ? "*" : anyProcess;
        fault.latencyMs = rng.pick([20, 50, 150, 400, 1_500]);
        fault.durationMs = rng.int(5_000, 60_000);
        break;
      case "pg_partition":
        // Shorter and longer than the leases.
        fault.durationMs = rng.chance(0.5)
          ? rng.int(1_000, profile.turnLeaseMs - 3_000)
          : longestLease + rng.int(2_000, 30_000);
        break;
      case "pg_reset":
        fault.target = rng.chance(0.3) ? "*" : anyProcess;
        break;
      case "pg_outage":
        fault.target = "*";
        fault.durationMs = rng.chance(0.7) ? rng.int(1_000, 10_000) : rng.int(10_000, 45_000);
        break;
      case "cutover_flip":
        fault.target = rng.chance(0.15) ? "*" : anyProcess;
        fault.scope = { kind: "global" };
        // How long a round-trip flip stays flipped.
        fault.durationMs = rng.int(30_000, 180_000);
        break;
      case "workspace_move":
        fault.target = "workspace";
        fault.scope = {
          kind: "workspace",
          index: rng.int(0, Math.max(0, (profile.movableWorkspaces ?? 1) - 1)),
        };
        break;
    }
    plan.push(fault);
    at += rng.int(profile.gapMs[0], profile.gapMs[1]);
  }
  return plan;
}

/** Applies global cutover flips. */
export interface CutoverActuator {
  flip(fault: PlannedFault): Promise<void>;
  /** Put every process back on its starting primary. */
  restore(): Promise<void>;
}

/** Applies per-workspace moves. */
export interface WorkspaceMover {
  move(fault: PlannedFault): Promise<void>;
}

export class RestartFlipActuator implements CutoverActuator {
  constructor(
    private readonly cluster: Cluster,
    private readonly timeline: Timeline,
    /** Flip back to the default primary after the fault's `durationMs`. */
    private readonly roundTrip = false,
  ) {}

  private async restartWith(process: ManagedProcess, primary: Primary): Promise<void> {
    await this.cluster.terminate(process, 20_000);
    process.primary = primary;
    await this.cluster.start(process);
  }

  async flip(fault: PlannedFault): Promise<void> {
    const targets =
      fault.target === "*" ? this.cluster.list() : [this.cluster.processes.get(fault.target)!];
    // Rolling, one process at a time, like a deploy.
    for (const process of targets) {
      const next: Primary = process.primary === "postgres" ? "temporal" : "postgres";
      this.timeline.record("fault.cutover_flip.process", { proc: process.name, primary: next });
      await this.restartWith(process, next);
    }
    if (!this.roundTrip) return;
    await Bun.sleep(fault.durationMs);
    const primary = this.cluster.defaultPrimary;
    for (const process of targets) {
      if (process.primary === primary) continue;
      this.timeline.record("fault.cutover_flip.process", {
        proc: process.name,
        primary,
        back: true,
      });
      await this.restartWith(process, primary);
    }
  }

  async restore(): Promise<void> {
    const primary = this.cluster.defaultPrimary;
    for (const process of this.cluster.list()) {
      if (process.primary !== primary) await this.restartWith(process, primary);
    }
  }
}

export type FaultCounts = Record<FaultType, number>;

export class FaultExecutor {
  readonly counts: FaultCounts = {
    kill: 0,
    pause: 0,
    listen_reset: 0,
    notify_drop: 0,
    pg_latency: 0,
    pg_partition: 0,
    pg_reset: 0,
    pg_outage: 0,
    cutover_flip: 0,
    workspace_move: 0,
  };
  /** Processes a running fault holds, so faults on one process do not overlap. */
  private readonly busy = new Set<string>();
  private readonly running = new Set<Promise<void>>();
  private stopped = false;
  private globalBusy = false;
  /** Faults skipped because their target was busy. */
  skipped = 0;

  constructor(
    private readonly cluster: Cluster,
    private readonly timeline: Timeline,
    private readonly cutover: CutoverActuator | undefined,
    private readonly mover?: WorkspaceMover,
  ) {}

  /** Whether a running fault owns this process (it restarts it itself). */
  holds(name: string): boolean {
    return this.busy.has(name) || this.globalBusy;
  }

  /** Run the plan from `startedAt`, until it ends or `stop()`. */
  async run(plan: PlannedFault[], startedAt: number): Promise<void> {
    for (const fault of plan) {
      const wait = startedAt + fault.atMs - Date.now();
      if (wait > 0) await this.sleep(wait);
      if (this.stopped) break;
      const work = this.apply(fault).catch((error) => {
        this.timeline.record("fault.error", {
          id: fault.id,
          type: fault.type,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      this.running.add(work);
      void work.finally(() => this.running.delete(work));
    }
  }

  private async sleep(ms: number): Promise<void> {
    const until = Date.now() + ms;
    while (!this.stopped && Date.now() < until) await Bun.sleep(Math.min(500, until - Date.now()));
  }

  /** Stop starting faults and wait until every running fault is undone. */
  async stop(): Promise<void> {
    this.stopped = true;
    while (this.running.size > 0) await Promise.allSettled([...this.running]);
  }

  private targets(fault: PlannedFault): ManagedProcess[] {
    if (fault.target === "*") return this.cluster.list();
    const process = this.cluster.processes.get(fault.target);
    return process ? [process] : [];
  }

  private async apply(fault: PlannedFault): Promise<void> {
    const targets = this.targets(fault);
    const names = targets.map((entry) => entry.name);
    // A move holds no process, so it also races outages and restarts.
    const holdsProcesses = fault.type !== "workspace_move";
    if (holdsProcesses && (this.globalBusy || names.some((name) => this.busy.has(name)))) {
      this.skipped += 1;
      return;
    }
    if (holdsProcesses && fault.target === "*" && this.busy.size > 0) {
      this.skipped += 1;
      return;
    }
    if (fault.target === "*") this.globalBusy = true;
    for (const name of names) this.busy.add(name);
    this.counts[fault.type] += 1;
    const started = Date.now();
    this.timeline.record(`fault.${fault.type}`, { ...fault, phase: "start" });
    try {
      await this.execute(fault, targets);
    } finally {
      for (const name of names) this.busy.delete(name);
      if (fault.target === "*") this.globalBusy = false;
      this.timeline.record(`fault.${fault.type}`, {
        id: fault.id,
        target: fault.target,
        phase: "end",
        ms: Date.now() - started,
      });
    }
  }

  private async execute(fault: PlannedFault, targets: ManagedProcess[]): Promise<void> {
    switch (fault.type) {
      case "kill": {
        const process = targets[0]!;
        await this.cluster.kill(process);
        await Bun.sleep(fault.restartAfterMs ?? 0);
        await this.cluster.start(process);
        return;
      }
      case "pause": {
        const process = targets[0]!;
        if (process.state !== "up") return;
        this.cluster.signal(process, "SIGSTOP");
        await Bun.sleep(fault.durationMs);
        this.cluster.signal(process, "SIGCONT");
        return;
      }
      case "listen_reset": {
        let count = 0;
        for (const process of targets) count += process.route.reset({ listenOnly: true });
        this.timeline.record("fault.listen_reset.connections", { id: fault.id, count });
        return;
      }
      case "notify_drop": {
        for (const process of targets) process.route.set({ dropNotifications: true });
        await Bun.sleep(fault.durationMs);
        for (const process of targets) process.route.set({ dropNotifications: false });
        return;
      }
      case "pg_latency": {
        for (const process of targets) process.route.set({ latencyMs: fault.latencyMs ?? 100 });
        await Bun.sleep(fault.durationMs);
        for (const process of targets) process.route.set({ latencyMs: 0 });
        return;
      }
      case "pg_partition": {
        for (const process of targets) process.route.set({ partitioned: true });
        await Bun.sleep(fault.durationMs);
        for (const process of targets) process.route.set({ partitioned: false });
        return;
      }
      case "pg_reset": {
        for (const process of targets) process.route.reset();
        return;
      }
      case "pg_outage": {
        for (const process of targets) {
          process.route.set({ refuse: true });
          process.route.reset();
        }
        await Bun.sleep(fault.durationMs);
        for (const process of targets) process.route.set({ refuse: false });
        return;
      }
      case "cutover_flip": {
        if (!this.cutover) return;
        await this.cutover.flip(fault);
        return;
      }
      case "workspace_move": {
        if (!this.mover) return;
        await this.mover.move(fault);
        return;
      }
    }
  }

  /** Undo everything: heal routes, continue stopped processes, start dead ones. */
  async healAll(): Promise<void> {
    for (const process of this.cluster.list()) {
      process.route.set({
        latencyMs: 0,
        partitioned: false,
        refuse: false,
        dropNotifications: false,
      });
      if (process.state === "stopped") this.cluster.signal(process, "SIGCONT");
    }
    await Promise.all(
      this.cluster.list().map(async (process) => {
        if (process.state === "down") await this.cluster.start(process);
      }),
    );
    await this.cutover?.restore();
  }
}
