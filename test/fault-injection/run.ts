#!/usr/bin/env bun
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import postgres from "postgres";
import { freePort } from "@opengeni/testing/compose";
import { ApiClient } from "./api";
import { Cluster, type ProcessKind } from "./cluster";
import {
  FaultExecutor,
  planFaults,
  RestartFlipActuator,
  type FaultProfile,
  type FaultType,
} from "./faults";
import { InvariantChecker } from "./invariants";
import { OperatorWorkspaceMover } from "./moves";
import { networkCutDocker, runNetworkCut } from "./netcut";
import { Rng } from "./rng";
import { composeServices, externalServices, type FaultServices } from "./services";
import {
  attributeStuckCases,
  causeWindows,
  StuckCheckerProbe,
  StuckLogScanner,
  summarizeStuckCases,
} from "./stuck-log";
import { Timeline } from "./timeline";
import { Workload, type WorkloadConfig } from "./workload";

/**
 * Randomized fault injection for the Postgres orchestrator
 * (docs/postgres-orchestrator.md), against real API and worker processes.
 * See test/fault-injection/README.md.
 *
 *   bun test/fault-injection/run.ts --profile short            # CI, ~10 min
 *   bun test/fault-injection/run.ts --profile long --duration 8h --cutover
 *   bun test/fault-injection/run.ts --profile long --moves --cutover   # per-workspace moves
 *   bun test/fault-injection/run.ts --seed 1234 ...             # replay a seed
 *   bun test/fault-injection/run.ts --scenario netcut           # dev VM, Docker
 */

type Profile = {
  processes: Record<ProcessKind, number>;
  durationMs: number;
  workload: WorkloadConfig;
  faults: Omit<FaultProfile, "durationMs" | "turnLeaseMs" | "sessionLeaseMs" | "movableWorkspaces">;
  /** Continuous checks: a turn unsettled this long is a stuck suspect. */
  stuckSuspectMs: number;
  /** After faults stop: everything settles within this (plus open timers). */
  settleBoundMs: number;
};

const ALL_FAULTS: Record<FaultType, number> = {
  kill: 5,
  pause: 4,
  listen_reset: 3,
  notify_drop: 3,
  pg_latency: 3,
  pg_partition: 3,
  pg_reset: 2,
  pg_outage: 1,
  cutover_flip: 0,
  workspace_move: 0,
};

/** Workspaces besides the default one in `--moves` runs; the default one is never listed. */
const MOVABLE_WORKSPACES = 3;

const PROFILES: Record<string, Profile> = {
  short: {
    processes: { api: 2, control: 2, turn: 2 },
    durationMs: 5 * 60_000,
    workload: {
      sessions: 8,
      messagesPerSession: [4, 12],
      thinkMs: [300, 4_000],
      turnMs: [200, 3_000],
      waitSeconds: [30, 40],
      weights: { message: 55, burst: 12, wait: 5, pause: 8, cancel: 1, job: 6 },
      maxInFlight: 3,
    },
    faults: { gapMs: [5_000, 14_000], weights: ALL_FAULTS },
    stuckSuspectMs: 4 * 60_000,
    settleBoundMs: 150_000,
  },
  long: {
    processes: { api: 2, control: 3, turn: 3 },
    durationMs: 8 * 3_600_000,
    workload: {
      sessions: 20,
      messagesPerSession: [5, 30],
      thinkMs: [300, 8_000],
      turnMs: [200, 6_000],
      waitSeconds: [30, 90],
      weights: { message: 55, burst: 12, wait: 5, pause: 8, cancel: 1, job: 6 },
      maxInFlight: 3,
    },
    // A calm window of 12 minutes every hour: no fault starts, so the
    // stuck-work checker is observed without faults (its graces are 2 to 10
    // minutes).
    faults: {
      gapMs: [10_000, 40_000],
      weights: ALL_FAULTS,
      calm: { everyMs: 3_600_000, lengthMs: 12 * 60_000 },
    },
    stuckSuspectMs: 10 * 60_000,
    settleBoundMs: 180_000,
  },
};

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

export function parseDuration(text: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/u.exec(text.trim());
  if (!match) throw new Error(`invalid duration ${text}`);
  const value = Number(match[1]);
  const unit = match[2] ?? "ms";
  return Math.round(value * { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[unit]!);
}

/**
 * `--processes api=1,control=2,turn=1` overrides the profile's process counts
 * (for smaller machines); kinds not named keep the profile's count.
 */
export function parseProcesses(
  text: string,
  base: Record<ProcessKind, number>,
): Record<ProcessKind, number> {
  const result = { ...base };
  for (const part of text.split(",")) {
    const match = /^(api|control|turn)=([1-9]\d*)$/u.exec(part.trim());
    if (!match) throw new Error(`invalid --processes entry ${part}`);
    result[match[1] as ProcessKind] = Number(match[2]);
  }
  return result;
}

async function portAllocator(range: string | undefined): Promise<() => Promise<number>> {
  if (!range) return freePort;
  const [low, high] = range.split("-").map(Number) as [number, number];
  let next = low;
  return async () => {
    while (next <= high) {
      const port = next++;
      const free = await new Promise<boolean>((done) => {
        const server = createServer();
        server.once("error", () => done(false));
        server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
      });
      if (free) return port;
    }
    throw new Error(`no free port left in ${range}`);
  };
}

async function main(): Promise<number> {
  const seed = Number(argument("seed") ?? Math.floor(Math.random() * 2 ** 31));
  const scenario = argument("scenario") ?? "chaos";
  const profileName = argument("profile") ?? "short";
  const baseProfile = PROFILES[profileName];
  if (!baseProfile) throw new Error(`unknown profile ${profileName}`);
  const profile: Profile = argument("processes")
    ? { ...baseProfile, processes: parseProcesses(argument("processes")!, baseProfile.processes) }
    : baseProfile;
  const durationMs = argument("duration")
    ? parseDuration(argument("duration")!)
    : profile.durationMs;
  const cutover = flag("cutover");
  const moves = flag("moves");
  const turnLeaseMs = Number(argument("turn-lease-ms") ?? 15_000);
  const sessionLeaseMs = 30_000;
  const repoRoot = resolve(new URL("../..", import.meta.url).pathname);
  const runName = `${scenario}-${profileName}-seed${seed}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const runDir = resolve(argument("run-dir") ?? join(repoRoot, ".fault-runs"), runName);
  mkdirSync(join(runDir, "logs"), { recursive: true });
  mkdirSync(join(runDir, "violations"), { recursive: true });
  console.log(
    `fault injection: seed=${seed} scenario=${scenario} profile=${profileName} duration=${durationMs} ms cutover=${cutover} moves=${moves}`,
  );
  const replay = [
    "bun test/fault-injection/run.ts",
    `--seed ${seed} --scenario ${scenario} --profile ${profileName} --duration ${durationMs}ms`,
    `--turn-lease-ms ${turnLeaseMs}`,
    argument("processes") ? `--processes ${argument("processes")}` : "",
    cutover ? "--cutover" : "",
    moves ? "--moves" : "",
    argument("faults") ? `--faults ${argument("faults")}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  console.log(`replay: ${replay}`);
  console.log(`run directory: ${runDir}`);
  const timeline = new Timeline(join(runDir, "timeline.jsonl"), flag("verbose"));
  timeline.record("run.start", {
    seed,
    scenario,
    profile: profileName,
    durationMs,
    cutover,
    moves,
  });
  const allocatePort = await portAllocator(argument("ports"));

  const servicesMode = argument("services") ?? (process.env.FAULT_PG_URL ? "external" : "compose");
  const database = `fault_${seed}_${Date.now().toString(36)}`;
  let services: FaultServices;
  if (servicesMode === "external") {
    const serverUrl = argument("pg-url") ?? process.env.FAULT_PG_URL;
    const natsUrl = argument("nats-url") ?? process.env.FAULT_NATS_URL;
    if (!serverUrl || !natsUrl)
      throw new Error("external services need FAULT_PG_URL and FAULT_NATS_URL");
    services = await externalServices({
      serverUrl,
      natsUrl,
      temporalHost: argument("temporal-host") ?? process.env.FAULT_TEMPORAL_HOST,
      database,
      keepDatabase: flag("keep-database"),
    });
  } else {
    services = await composeServices({ temporal: cutover || moves });
  }
  if ((cutover || moves) && !services.temporalHost)
    throw new Error("--cutover and --moves need Temporal");

  const rng = new Rng(seed);
  const docker = scenario === "netcut" ? networkCutDocker() : undefined;
  const cluster = new Cluster({
    repoRoot,
    runDir,
    services,
    taskQueue: `fault-${seed}`,
    host: "127.0.0.1",
    ...(docker ? { balancerHost: docker.gateway } : {}),
    allocatePort,
    turnLeaseMs,
    cutover,
    moves,
    timeline,
  });
  const admin = postgres(services.adminUrl, { max: 4, onnotice: () => undefined });
  let exitCode = 0;
  try {
    await cluster.startBalancer();
    if (docker) {
      exitCode = await runNetworkCut({
        cluster,
        services,
        admin,
        timeline,
        runDir,
        rng,
        turnLeaseMs,
        allocatePort,
        iterations: Number(argument("iterations") ?? 3),
        repoRoot,
        network: docker,
      });
      return exitCode;
    }
    for (const kind of ["api", "control", "turn"] as const) {
      for (let index = 1; index <= profile.processes[kind]; index += 1) {
        await cluster.add(`${kind}-${index}`, kind);
      }
    }
    for (const api of cluster.list("api")) await cluster.start(api);
    await Promise.all(
      cluster
        .list()
        .filter((entry) => entry.kind !== "api")
        .map((entry) => cluster.start(entry)),
    );
    const client = new ApiClient(cluster, rng.fork("api"));
    await client.init();
    // Per-workspace moves: more workspaces next to the default one, which
    // stays on the deployment default (Temporal); one starts moving to
    // Postgres right away, so both engines run work from the start.
    const mover = moves
      ? new OperatorWorkspaceMover(admin, timeline, {
          repoRoot,
          maintenanceUrl: services.adminUrl,
          movable: () => client.workspaces.slice(1),
        })
      : undefined;
    if (mover) {
      const created = await client.addWorkspaces(MOVABLE_WORKSPACES, `fault ${seed}`);
      timeline.record("run.workspaces", { default: client.workspaceId, movable: created });
      await mover.moveTo(created[0]!, "postgres");
    }

    // `--faults kill,pause` limits the plan to those types; `--faults none`
    // runs the workload alone (a baseline).
    const only = argument("faults")
      ?.split(",")
      .map((entry) => entry.trim());
    const weights: Partial<Record<FaultType, number>> = {
      ...profile.faults.weights,
      cutover_flip: cutover ? 2 : 0,
      workspace_move: moves ? 3 : 0,
    };
    if (only) {
      for (const type of Object.keys(weights) as FaultType[]) {
        if (!only.includes(type)) weights[type] = 0;
      }
    }
    const plan = Object.values(weights).some((weight) => (weight ?? 0) > 0)
      ? planFaults(
          rng.fork("faults"),
          {
            ...profile.faults,
            weights,
            durationMs,
            turnLeaseMs,
            sessionLeaseMs,
            movableWorkspaces: MOVABLE_WORKSPACES,
          },
          cluster.list().map((entry) => ({ name: entry.name, kind: entry.kind })),
        )
      : [];
    writeFileSync(join(runDir, "plan.json"), JSON.stringify(plan, null, 1));
    const planned: Record<string, number> = {};
    for (const fault of plan) planned[fault.type] = (planned[fault.type] ?? 0) + 1;
    console.log(`fault plan: ${plan.length} faults ${JSON.stringify(planned)}`);

    const workload = new Workload(
      client,
      admin,
      rng.fork("workload"),
      profile.workload,
      timeline,
      "",
    );
    const checker = new InvariantChecker(admin, workload, timeline, cluster.ledgerDir, {
      turnLeaseMs,
      sessionLeaseMs,
      movesSettleableSince: () => cluster.allDefaultPrimarySince(),
    });
    const executor = new FaultExecutor(
      cluster,
      timeline,
      cutover ? new RestartFlipActuator(cluster, timeline, moves) : undefined,
      mover,
    );
    // The engine's stuck-work checker, from the workers' logs.
    const stuckLog = new StuckLogScanner(join(runDir, "logs"));
    const stuckLookbackMs = Math.max(turnLeaseMs, sessionLeaseMs) + 60_000;
    const stuckProbe = new StuckCheckerProbe(async () => {
      const [row] = await admin<Array<{ held: number }>>`
        select count(*)::int as held from pg_locks
        where locktype = 'advisory' and granted
          and classid::bigint = (hashtext('opengeni_orchestrator_stuck_work')::bigint & 4294967295)`;
      return row?.held ?? 0;
    });
    stuckProbe.start();
    const startedAt = Date.now();
    workload.start();
    const faultRun = executor.run(plan, startedAt);

    // Supervisor: restart processes that died on their own (a crash is
    // recorded); faults restart their own victims.
    const loops = { supervising: true, checking: true };
    const supervisor = (async () => {
      while (loops.supervising) {
        await Bun.sleep(2_000);
        for (const entry of cluster.list()) {
          if (entry.state === "down" && !executor.holds(entry.name)) {
            await cluster.start(entry).catch((error) =>
              timeline.record("process.restart_failed", {
                proc: entry.name,
                error: String(error),
              }),
            );
          }
        }
      }
    })();
    // Continuous checks while faults run.
    const suspects: Array<{ at: number; kind: string; detail: string }> = [];
    const continuous = (async () => {
      let lastFencing = startedAt;
      while (loops.checking) {
        await Bun.sleep(60_000);
        if (!loops.checking) break;
        try {
          const now = Date.now();
          await checker.checkFencing(lastFencing - 10 * 60_000);
          lastFencing = now;
          for (const finding of await checker.checkStuck(profile.stuckSuspectMs, false)) {
            suspects.push({ at: now, kind: finding.kind, detail: finding.detail });
            timeline.record("invariant.stuck_suspect", {
              kind: finding.kind,
              detail: finding.detail,
              session: finding.sessionId,
              turn: finding.turnId,
            });
          }
          for (const entry of attributeStuckCases(
            stuckLog.scan(),
            causeWindows(timeline.events),
            stuckLookbackMs,
          )) {
            timeline.record("engine.stuck_work", {
              ...entry,
              blamed: entry.blamed.map((cause) => `${cause.type}#${cause.id ?? cause.target}`),
            });
          }
          const elapsed = Math.round((now - startedAt) / 60_000);
          console.log(
            `[${elapsed} min] messages=${workload.messages.length} faults=${JSON.stringify(executor.counts)} violations=${checker.violations.length} suspects=${suspects.length} stuck_work_cases=${stuckLog.cases.length}`,
          );
        } catch (error) {
          timeline.record("check.error", { error: String(error) });
        }
      }
    })();

    while (Date.now() - startedAt < durationMs) await Bun.sleep(1_000);
    timeline.record("run.faults_stopping");
    await executor.stop();
    await faultRun;
    await executor.healAll();
    const faultsStoppedAt = Date.now();
    timeline.record("run.faults_stopped");
    await workload.stop();
    timeline.record("run.workload_stopped");

    // Settle: everything must finish within the bound (plus open timers).
    // Turns on Temporal (flips, moves) recover from a dead worker only after
    // the turn activity's heartbeat timeout (2 minutes), so the bound grows
    // by that much there.
    const settleBoundMs = profile.settleBoundMs + (cutover || moves ? 120_000 : 0);
    let settledAt: number | null = null;
    // The bound runs from the end of faults, or from the last open timer's
    // deadline when that is later (a timer may start late: its turn waited),
    // or from the expiry of a job a killed worker still holds.
    for (;;) {
      const settleDeadline =
        Math.max(
          faultsStoppedAt,
          await checker.openWaitDeadline().catch(() => 0),
          await checker.activeJobExpiry().catch(() => 0),
        ) + settleBoundMs;
      if (Date.now() >= settleDeadline) break;
      const pending = await checker.checkStuck(0, false);
      if (pending.length === 0) {
        settledAt = Date.now();
        break;
      }
      await Bun.sleep(5_000);
    }
    loops.checking = false;
    loops.supervising = false;
    await Promise.allSettled([continuous, supervisor, stuckProbe.stop()]);
    if (settledAt === null) await checker.checkStuck(0, true);
    timeline.record("run.settled", {
      settledAt,
      settleMs: settledAt ? settledAt - faultsStoppedAt : null,
    });
    const stats = await checker.checkFinal();
    // Stuck-work checker cases: a repair no fault explains is a violation.
    stuckLog.scan();
    const stuckCases = attributeStuckCases(
      stuckLog.cases,
      causeWindows(timeline.events),
      stuckLookbackMs,
    );
    for (const entry of stuckCases) {
      if (entry.repair && entry.cause !== "fault") checker.reportRepairWithoutFault(entry);
    }
    writeFileSync(join(runDir, "stuck-work.json"), JSON.stringify(stuckCases, null, 1));

    for (const [index, violation] of checker.violations.entries()) {
      writeFileSync(
        join(runDir, "violations", `${String(index + 1).padStart(3, "0")}-${violation.kind}.json`),
        JSON.stringify(await checker.dump(violation), null, 1),
      );
    }
    const crashes = cluster
      .list()
      .map((entry) => ({ proc: entry.name, unexpectedExits: entry.unexpectedExits }));
    const strict = flag("strict");
    const failing = checker.violations.filter((violation) => strict || !violation.known);
    const known = checker.violations.filter((violation) => !strict && violation.known);
    const brief = (violation: (typeof checker.violations)[number]) => ({
      invariant: violation.invariant,
      kind: violation.kind,
      key: violation.key,
      session: violation.sessionId,
      turn: violation.turnId,
      detail: violation.detail,
    });
    const summary = {
      seed,
      scenario,
      profile: profileName,
      cutover,
      moves,
      startedAt: new Date(startedAt).toISOString(),
      faultsStoppedAt: new Date(faultsStoppedAt).toISOString(),
      hours: Number(((faultsStoppedAt - startedAt) / 3_600_000).toFixed(2)),
      faultsPlanned: planned,
      faultsInjected: executor.counts,
      faultsSkippedBusy: executor.skipped,
      settleMsAfterFaults: settledAt ? settledAt - faultsStoppedAt : null,
      stats,
      stuckSuspectsDuringFaults: suspects.length,
      engineStuckWork: {
        ...summarizeStuckCases(stuckCases),
        checkFailures: stuckLog.checkFailures,
        checkerSeenInMinutes: `${stuckProbe.seen}/${stuckProbe.probes}`,
      },
      ...(mover
        ? {
            workspaces: {
              default: client.workspaceId,
              movable: client.workspaces.slice(1),
              moves: mover.moves,
              moveFailures: mover.failures,
              movesRefusedWhilePostgresPrimary: mover.refused,
              listedAtEnd: await mover.listed().catch(() => []),
            },
          }
        : {}),
      unexpectedProcessExits: crashes.filter((entry) => entry.unexpectedExits > 0),
      violations: failing.map(brief),
      knownFindings: known.map((violation) => ({ ...brief(violation), known: violation.known })),
      invariants: {
        no_lost_turn: failing.filter((entry) => entry.invariant === "no_lost_turn").length === 0,
        no_double_execution:
          failing.filter((entry) => entry.invariant === "no_double_execution").length === 0,
        no_stuck_work: failing.filter((entry) => entry.invariant === "no_stuck_work").length === 0,
        no_repair_without_fault:
          failing.filter((entry) => entry.invariant === "no_repair_without_fault").length === 0,
      },
      replay,
    };
    writeFileSync(join(runDir, "summary.json"), JSON.stringify(summary, null, 2));
    console.log(JSON.stringify(summary, null, 2));
    exitCode = failing.length > 0 ? 1 : 0;
    console.log(
      exitCode === 0
        ? `PASS: all invariants held (${known.length} known findings)`
        : `FAIL: ${failing.length} violations, see ${join(runDir, "violations")}`,
    );
    return exitCode;
  } catch (error) {
    console.error(error);
    timeline.record("run.error", {
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
    exitCode = 2;
    return 2;
  } finally {
    await cluster.close().catch(() => undefined);
    await admin.end({ timeout: 5 }).catch(() => undefined);
    // A failed run on external services keeps its database for the
    // investigation; drop it by hand afterwards.
    const keepFailed = exitCode !== 0 && servicesMode === "external";
    if (keepFailed) console.log(`database kept for investigation: ${services.database}`);
    if (!flag("keep-database") && !keepFailed) await services.down().catch(() => undefined);
  }
}

if (import.meta.main) {
  process.exit(await main());
}
