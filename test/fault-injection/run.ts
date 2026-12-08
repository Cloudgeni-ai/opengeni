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
import { networkCutDocker, runNetworkCut } from "./netcut";
import { Rng } from "./rng";
import { composeServices, externalServices, type FaultServices } from "./services";
import { Timeline } from "./timeline";
import { Workload, type WorkloadConfig } from "./workload";

/**
 * Randomized fault injection for the Postgres orchestrator
 * (docs/postgres-orchestrator.md), against real API and worker processes.
 * See test/fault-injection/README.md.
 *
 *   bun test/fault-injection/run.ts --profile short            # CI, ~10 min
 *   bun test/fault-injection/run.ts --profile long --duration 8h --cutover
 *   bun test/fault-injection/run.ts --seed 1234 ...             # replay a seed
 *   bun test/fault-injection/run.ts --scenario netcut           # dev VM, Docker
 */

type Profile = {
  processes: Record<ProcessKind, number>;
  durationMs: number;
  workload: WorkloadConfig;
  faults: Omit<FaultProfile, "durationMs" | "turnLeaseMs" | "sessionLeaseMs">;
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
};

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
    faults: { gapMs: [10_000, 40_000], weights: ALL_FAULTS },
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
  const profile = PROFILES[profileName];
  if (!profile) throw new Error(`unknown profile ${profileName}`);
  const durationMs = argument("duration") ? parseDuration(argument("duration")!) : profile.durationMs;
  const cutover = flag("cutover");
  const turnLeaseMs = Number(argument("turn-lease-ms") ?? 15_000);
  const sessionLeaseMs = 30_000;
  const repoRoot = resolve(new URL("../..", import.meta.url).pathname);
  const runName = `${scenario}-${profileName}-seed${seed}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const runDir = resolve(argument("run-dir") ?? join(repoRoot, ".fault-runs"), runName);
  mkdirSync(join(runDir, "logs"), { recursive: true });
  mkdirSync(join(runDir, "violations"), { recursive: true });
  console.log(`fault injection: seed=${seed} scenario=${scenario} profile=${profileName} duration=${durationMs} ms cutover=${cutover}`);
  const replay = [
    "bun test/fault-injection/run.ts",
    `--seed ${seed} --scenario ${scenario} --profile ${profileName} --duration ${durationMs}ms`,
    `--turn-lease-ms ${turnLeaseMs}`,
    cutover ? "--cutover" : "",
    argument("faults") ? `--faults ${argument("faults")}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  console.log(`replay: ${replay}`);
  console.log(`run directory: ${runDir}`);
  const timeline = new Timeline(join(runDir, "timeline.jsonl"), flag("verbose"));
  timeline.record("run.start", { seed, scenario, profile: profileName, durationMs, cutover });
  const allocatePort = await portAllocator(argument("ports"));

  const servicesMode = argument("services") ?? (process.env.FAULT_PG_URL ? "external" : "compose");
  const database = `fault_${seed}_${Date.now().toString(36)}`;
  let services: FaultServices;
  if (servicesMode === "external") {
    const serverUrl = argument("pg-url") ?? process.env.FAULT_PG_URL;
    const natsUrl = argument("nats-url") ?? process.env.FAULT_NATS_URL;
    if (!serverUrl || !natsUrl) throw new Error("external services need FAULT_PG_URL and FAULT_NATS_URL");
    services = await externalServices({
      serverUrl,
      natsUrl,
      temporalHost: argument("temporal-host") ?? process.env.FAULT_TEMPORAL_HOST,
      database,
      keepDatabase: flag("keep-database"),
    });
  } else {
    services = await composeServices({ temporal: cutover });
  }
  if (cutover && !services.temporalHost) throw new Error("--cutover needs Temporal");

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
    await Promise.all(cluster.list().filter((entry) => entry.kind !== "api").map((entry) => cluster.start(entry)));
    const client = new ApiClient(cluster, rng.fork("api"));
    await client.init();

    // `--faults kill,pause` limits the plan to those types; `--faults none`
    // runs the workload alone (a baseline).
    const only = argument("faults")?.split(",").map((entry) => entry.trim());
    const weights: Partial<Record<FaultType, number>> = {
      ...profile.faults.weights,
      cutover_flip: cutover ? 2 : 0,
    };
    if (only) {
      for (const type of Object.keys(weights) as FaultType[]) {
        if (!only.includes(type)) weights[type] = 0;
      }
    }
    const plan = Object.values(weights).some((weight) => (weight ?? 0) > 0)
      ? planFaults(
          rng.fork("faults"),
          { ...profile.faults, weights, durationMs, turnLeaseMs, sessionLeaseMs },
          cluster.list().map((entry) => ({ name: entry.name, kind: entry.kind })),
        )
      : [];
    writeFileSync(join(runDir, "plan.json"), JSON.stringify(plan, null, 1));
    const planned: Record<string, number> = {};
    for (const fault of plan) planned[fault.type] = (planned[fault.type] ?? 0) + 1;
    console.log(`fault plan: ${plan.length} faults ${JSON.stringify(planned)}`);

    const workload = new Workload(client, admin, rng.fork("workload"), profile.workload, timeline, "");
    const checker = new InvariantChecker(admin, workload, timeline, cluster.ledgerDir, {
      turnLeaseMs,
      sessionLeaseMs,
    });
    const executor = new FaultExecutor(
      cluster,
      timeline,
      cutover ? new RestartFlipActuator(cluster, timeline) : undefined,
    );
    const startedAt = Date.now();
    workload.start();
    const faultRun = executor.run(plan, startedAt);

    // Supervisor: restart processes that died on their own (a crash is
    // recorded); faults restart their own victims.
    let supervising = true;
    const supervisor = (async () => {
      while (supervising) {
        await Bun.sleep(2_000);
        for (const entry of cluster.list()) {
          if (entry.state === "down" && !executor.holds(entry.name)) {
            await cluster.start(entry).catch((error) =>
              timeline.record("process.restart_failed", { proc: entry.name, error: String(error) }),
            );
          }
        }
      }
    })();
    // Continuous checks while faults run.
    const suspects: Array<{ at: number; kind: string; detail: string }> = [];
    let checking = true;
    const continuous = (async () => {
      let lastFencing = startedAt;
      while (checking) {
        await Bun.sleep(60_000);
        if (!checking) break;
        try {
          const now = Date.now();
          await checker.checkFencing(lastFencing - 10 * 60_000);
          lastFencing = now;
          for (const finding of await checker.checkStuck(profile.stuckSuspectMs, false)) {
            suspects.push({ at: now, kind: finding.kind, detail: finding.detail });
            timeline.record("invariant.stuck_suspect", { kind: finding.kind, detail: finding.detail, session: finding.sessionId, turn: finding.turnId });
          }
          const elapsed = Math.round((now - startedAt) / 60_000);
          console.log(
            `[${elapsed} min] messages=${workload.messages.length} faults=${JSON.stringify(executor.counts)} violations=${checker.violations.length} suspects=${suspects.length}`,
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
        ) + profile.settleBoundMs;
      if (Date.now() >= settleDeadline) break;
      const pending = await checker.checkStuck(0, false);
      if (pending.length === 0) {
        settledAt = Date.now();
        break;
      }
      await Bun.sleep(5_000);
    }
    checking = false;
    supervising = false;
    await Promise.allSettled([continuous, supervisor]);
    if (settledAt === null) await checker.checkStuck(0, true);
    timeline.record("run.settled", { settledAt, settleMs: settledAt ? settledAt - faultsStoppedAt : null });
    const stats = await checker.checkFinal();

    for (const [index, violation] of checker.violations.entries()) {
      writeFileSync(
        join(runDir, "violations", `${String(index + 1).padStart(3, "0")}-${violation.kind}.json`),
        JSON.stringify(await checker.dump(violation), null, 1),
      );
    }
    const crashes = cluster.list().map((entry) => ({ proc: entry.name, unexpectedExits: entry.unexpectedExits }));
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
      startedAt: new Date(startedAt).toISOString(),
      faultsStoppedAt: new Date(faultsStoppedAt).toISOString(),
      hours: Number(((faultsStoppedAt - startedAt) / 3_600_000).toFixed(2)),
      faultsPlanned: planned,
      faultsInjected: executor.counts,
      faultsSkippedBusy: executor.skipped,
      settleMsAfterFaults: settledAt ? settledAt - faultsStoppedAt : null,
      stats,
      stuckSuspectsDuringFaults: suspects.length,
      unexpectedProcessExits: crashes.filter((entry) => entry.unexpectedExits > 0),
      violations: failing.map(brief),
      knownFindings: known.map((violation) => ({ ...brief(violation), known: violation.known })),
      invariants: {
        no_lost_turn: failing.filter((entry) => entry.invariant === "no_lost_turn").length === 0,
        no_double_execution:
          failing.filter((entry) => entry.invariant === "no_double_execution").length === 0,
        no_stuck_work: failing.filter((entry) => entry.invariant === "no_stuck_work").length === 0,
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
    timeline.record("run.error", { error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
    return 2;
  } finally {
    await cluster.close().catch(() => undefined);
    await admin.end({ timeout: 5 }).catch(() => undefined);
    if (!flag("keep-database")) await services.down().catch(() => undefined);
  }
}

if (import.meta.main) {
  process.exit(await main());
}
