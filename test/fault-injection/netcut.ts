import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type postgres from "postgres";
import { ApiClient } from "./api";
import type { Cluster, ManagedProcess } from "./cluster";
import { InvariantChecker, readLedger, type WorkloadRecord } from "./invariants";
import { formatDirective, type FaultDirective, type LedgerEntry } from "./ledger-model";
import type { Rng } from "./rng";
import type { FaultServices } from "./services";
import type { Timeline } from "./timeline";
import type { ActorSession, SentMessage } from "./workload";

/**
 * Mid-turn network cut of a turn worker (needs Docker and passwordless sudo
 * for `nsenter`, as on the dev VM).
 *
 * The victim is a real turn worker in a container on the services' Docker
 * network; a rescuer turn worker, a control worker and an API run on the
 * host. The rescuer is stopped (SIGSTOP) while a turn starts, so the turn
 * lands on the victim; once the victim's model call is streaming, the
 * victim's network is cut and the rescuer continued. Three cases per
 * iteration:
 *
 * - `short`: the cut is shorter than the turn lease, then the network comes
 *   back. The victim must keep and finish the turn; no second attempt.
 * - `long`: the cut is longer than the turn lease. The coordinator must
 *   recover the turn onto the rescuer, which finishes it; when the victim
 *   comes back, its late writes must be rejected by fencing.
 *   The victim's model call finishes during the cut, so its reply is ready
 *   but cannot be sent.
 * - `zombie`: as `long`, but the victim's model call outlasts the cut, so
 *   the victim is still running the turn when its lease runs out. Measures
 *   when the victim stops on its own (a worker stops a turn whose renewals
 *   failed for a whole lease) or whether it runs on until it is fenced.
 *
 * Cuts alternate between `docker network disconnect` (the interface goes
 * away: sends fail) and an iptables DROP inside the container's network
 * namespace (a silent black hole: sends hang).
 *
 * Checks: one completed turn and one committed reply per message, the
 * committing attempt, late writes, and the client's SSE stream (it sees the
 * turn complete once, the committed reply once, in order, without gaps).
 * Recovery times are measured from the cut and from the restore.
 */

export type NetworkCutOptions = {
  cluster: Cluster;
  services: FaultServices;
  admin: postgres.Sql;
  timeline: Timeline;
  runDir: string;
  rng: Rng;
  turnLeaseMs: number;
  allocatePort: () => Promise<number>;
  iterations: number;
  repoRoot: string;
  network: NetworkCutDocker;
};

export type NetworkCutDocker = {
  network: string;
  /** Container-side PostgreSQL address (`host:port`). */
  pgAddress: string;
  natsUrl: string;
  image: string;
  containerPrefix: string;
  gateway: string;
};

export function networkCutDocker(): NetworkCutDocker {
  const network = Bun.env.FAULT_DOCKER_NETWORK ?? "fault-net";
  const inspect = Bun.spawnSync([
    "docker",
    "network",
    "inspect",
    network,
    "-f",
    "{{(index .IPAM.Config 0).Gateway}}",
  ]);
  const gateway = inspect.stdout.toString().trim();
  if (inspect.exitCode !== 0 || !gateway) {
    throw new Error(`netcut needs the Docker network ${network}: ${inspect.stderr.toString()}`);
  }
  return {
    network,
    gateway,
    pgAddress: Bun.env.FAULT_NETCUT_PG ?? "fault-pg:5432",
    natsUrl: Bun.env.FAULT_NETCUT_NATS ?? "nats://fault-nats:4222",
    image: Bun.env.FAULT_NETCUT_IMAGE ?? "ubuntu:24.04",
    containerPrefix: Bun.env.FAULT_NETCUT_CONTAINER_PREFIX ?? "fault-netcut",
  };
}

type CutMethod = "disconnect" | "drop";

export type NetworkCutResult = {
  iteration: number;
  case: CutCase;
  method: CutMethod;
  key: string;
  sessionId: string;
  turnId: string | null;
  cutMs: number;
  turnLeaseMs: number;
  turnStatus: string | null;
  attempts: Array<{ generation: number; outcome: string | null; proc: string | null }>;
  committedReplies: number;
  committedBy: string | null;
  victimModelCall: "end" | "abandon" | "none" | "open";
  lateRejectedEvents: number;
  lateCurrentWrites: number;
  /** Events of the cut-off attempt after the rescuer's first event (atMs: from the restore). */
  lateEvents: Array<{ sequence: number; type: string; association: string | null; atMs: number }>;
  stream: {
    turnCompleted: number;
    replies: number;
    gaps: number;
    zombieReplyVisible: boolean;
    ended: boolean;
  };
  /**
   * Long cut, from the cut: the victim's dispatch declared lost (lease expiry
   * noticed), the replacement dispatch started on the rescuer, and the
   * rescuer's model call (takeover, which adds the rescuer's turn startup).
   */
  cutToLostMs: number | null;
  cutToRedispatchMs: number | null;
  takeoverMs: number | null;
  cutToCompletedMs: number | null;
  restoreToCompletedMs: number | null;
  /** From the restore to the victim's first rejected late write (long). */
  restoreToFencedMs: number | null;
  /** From the restore to the coordinator recording the old attempt quiesced (long). */
  restoreToQuiescedMs: number | null;
  /** From the cut to the victim's model call ending or being abandoned. */
  cutToVictimStoppedMs: number | null;
  /** The victim stopped its model call before its network came back. */
  victimStoppedBeforeRestore: boolean | null;
  failures: string[];
};

type CutCase = "short" | "long" | "zombie";
const CUT_CASES: readonly CutCase[] = ["short", "long", "zombie"];

class Victim {
  private proc?: ReturnType<typeof Bun.spawn>;
  readonly name: string;
  readonly logFile: string;
  ip = "";

  constructor(
    private readonly options: NetworkCutOptions,
    private readonly env: Record<string, string>,
  ) {
    this.name = `${options.network.containerPrefix}-victim-${process.pid}`;
    this.logFile = join(options.runDir, "logs", "turn-victim.log");
  }

  async start(): Promise<void> {
    spawnQuiet(["docker", "rm", "-f", this.name]);
    const envFile = join(this.options.runDir, "victim.env");
    writeFileSync(
      envFile,
      Object.entries(this.env)
        .map(([key, value]) => `${key}=${value}`)
        .join("\n"),
      { mode: 0o600 },
    );
    const bun = Bun.which("bun") ?? process.execPath;
    const uid = process.getuid?.() ?? 1000;
    const gid = process.getgid?.() ?? 1000;
    const offset = fileSize(this.logFile);
    const log = openSync(this.logFile, "a");
    this.proc = Bun.spawn(
      [
        "docker",
        "run",
        "--rm",
        "--name",
        this.name,
        "--network",
        this.options.network.network,
        "--user",
        `${uid}:${gid}`,
        "--cpus",
        "1",
        "-v",
        `${this.options.repoRoot}:${this.options.repoRoot}`,
        "-v",
        `${this.options.runDir}:${this.options.runDir}`,
        "-v",
        `${bun}:/usr/local/bin/bun:ro`,
        "-w",
        this.options.repoRoot,
        "--env-file",
        envFile,
        this.options.network.image,
        "bun",
        "--no-env-file",
        "test/fault-injection/worker.ts",
      ],
      { stdin: "ignore", stdout: log, stderr: log },
    );
    closeSync(log);
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      if (
        readFileSync(this.logFile).subarray(offset).toString().includes("fault worker turn ready")
      ) {
        this.ip = spawnText([
          "docker",
          "inspect",
          this.name,
          "-f",
          `{{(index .NetworkSettings.Networks "${this.options.network.network}").IPAddress}}`,
        ]);
        this.options.timeline.record("netcut.victim_ready", { container: this.name, ip: this.ip });
        return;
      }
      if (this.proc.exitCode !== null)
        throw new Error(`victim exited during startup, see ${this.logFile}`);
      await Bun.sleep(500);
    }
    throw new Error("victim was not ready in time");
  }

  running(): boolean {
    return spawnText(["docker", "inspect", this.name, "-f", "{{.State.Running}}"]) === "true";
  }

  async cut(method: CutMethod): Promise<void> {
    if (method === "disconnect") {
      spawnChecked(["docker", "network", "disconnect", this.options.network.network, this.name]);
    } else {
      const pid = spawnText(["docker", "inspect", this.name, "-f", "{{.State.Pid}}"]);
      for (const chain of ["INPUT", "OUTPUT"]) {
        spawnChecked([
          "sudo",
          "-n",
          "nsenter",
          "-t",
          pid,
          "-n",
          "iptables",
          "-I",
          chain,
          "1",
          "!",
          chain === "INPUT" ? "-i" : "-o",
          "lo",
          "-j",
          "DROP",
        ]);
      }
    }
  }

  async heal(method: CutMethod): Promise<void> {
    if (method === "disconnect") {
      spawnChecked([
        "docker",
        "network",
        "connect",
        "--ip",
        this.ip,
        this.options.network.network,
        this.name,
      ]);
    } else {
      const pid = spawnText(["docker", "inspect", this.name, "-f", "{{.State.Pid}}"]);
      for (const chain of ["INPUT", "OUTPUT"]) {
        spawnChecked([
          "sudo",
          "-n",
          "nsenter",
          "-t",
          pid,
          "-n",
          "iptables",
          "-D",
          chain,
          "!",
          chain === "INPUT" ? "-i" : "-o",
          "lo",
          "-j",
          "DROP",
        ]);
      }
    }
  }

  async stop(): Promise<void> {
    spawnQuiet(["docker", "rm", "-f", this.name]);
    await this.proc?.exited;
  }
}

function spawnQuiet(command: string[]): void {
  Bun.spawnSync(command, { stdout: "ignore", stderr: "ignore" });
}

function spawnText(command: string[]): string {
  return Bun.spawnSync(command).stdout.toString().trim();
}

function spawnChecked(command: string[]): void {
  const result = Bun.spawnSync(command);
  if (result.exitCode !== 0) {
    throw new Error(`${command.join(" ")} failed: ${result.stderr.toString()}`);
  }
}

function fileSize(path: string): number {
  try {
    return Bun.file(path).size;
  } catch {
    return 0;
  }
}

/** A client following the session's SSE stream from the start. */
class StreamWatcher {
  readonly events: Array<{ sequence: number; type: string; turnId?: string; text?: string }> = [];
  private readonly abort = new AbortController();
  done: Promise<void>;
  ended = false;

  constructor(url: string) {
    this.done = this.follow(url).catch(() => undefined);
  }

  private async follow(url: string): Promise<void> {
    let after = 0;
    // Reconnect like a client (Last-Event-ID) if the API drops the stream.
    while (!this.abort.signal.aborted) {
      try {
        const response = await fetch(`${url}?after=${after}`, { signal: this.abort.signal });
        if (!response.ok || !response.body) throw new Error(`stream HTTP ${response.status}`);
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          buffer += decoder.decode(next.value, { stream: true });
          const parts = buffer.split("\n\n");
          buffer = parts.pop() ?? "";
          for (const part of parts) {
            const data = part
              .split("\n")
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart())
              .join("\n");
            if (!data) continue;
            try {
              const event = JSON.parse(data) as {
                sequence: number;
                type: string;
                turnId?: string;
                payload?: { text?: string };
              };
              if (typeof event.sequence !== "number") continue;
              after = Math.max(after, event.sequence);
              this.events.push({
                sequence: event.sequence,
                type: event.type,
                ...(event.turnId ? { turnId: event.turnId } : {}),
                ...(typeof event.payload?.text === "string" ? { text: event.payload.text } : {}),
              });
            } catch {
              // Not an event.
            }
          }
        }
      } catch {
        if (this.abort.signal.aborted) return;
      }
      await Bun.sleep(500);
    }
  }

  async stop(): Promise<void> {
    this.abort.abort();
    await this.done;
  }
}

async function until<T>(
  probe: () => Promise<T | null | undefined> | T | null | undefined,
  timeoutMs: number,
  everyMs = 200,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== null && value !== undefined && value !== false) return value as T;
    await Bun.sleep(everyMs);
  }
  return null;
}

export async function runNetworkCut(options: NetworkCutOptions): Promise<number> {
  const { cluster, admin, timeline, turnLeaseMs } = options;
  const api = await cluster.add("api-1", "api");
  const control = await cluster.add("control-1", "control");
  const rescuer = await cluster.add("turn-rescuer", "turn");
  await cluster.start(api);
  await Promise.all([cluster.start(control), cluster.start(rescuer)]);
  const victimEnv = cluster.envFor({ ...rescuer, name: "turn-victim" } as ManagedProcess);
  const runtime = new URL(options.services.runtimeUrl);
  const [pgHost, pgPort] = options.network.pgAddress.split(":") as [string, string];
  runtime.hostname = pgHost;
  runtime.port = pgPort;
  victimEnv.OPENGENI_DATABASE_URL = runtime.toString();
  victimEnv.OPENGENI_NATS_URL = options.network.natsUrl;
  victimEnv.PATH = "/usr/local/bin:/usr/bin:/bin";
  victimEnv.HOME = "/tmp";
  victimEnv.FAULT_PROC = "turn-victim";
  delete victimEnv.OPENGENI_TEMPORAL_HOST;
  victimEnv.OPENGENI_ORCHESTRATOR_DRAIN = "false";
  const victim = new Victim(options, victimEnv);
  const client = new ApiClient(cluster, options.rng.fork("api"));
  const record: WorkloadRecord = { sessions: [], messages: [], controls: [] };
  const results: NetworkCutResult[] = [];
  try {
    await victim.start();
    await client.init();
    for (let iteration = 1; iteration <= options.iterations; iteration += 1) {
      for (const which of CUT_CASES) {
        const method: CutMethod = iteration % 2 === 1 ? "drop" : "disconnect";
        if (!victim.running()) await victim.start();
        const result = await runCase(options, {
          iteration,
          which,
          method,
          victim,
          rescuer,
          client,
          record,
        });
        results.push(result);
        console.log(
          `netcut ${iteration}/${which}/${method}: ${result.failures.length === 0 ? "ok" : `FAIL ${result.failures.join("; ")}`} ` +
            `cut=${result.cutMs} ms lost=${result.cutToLostMs ?? "-"} ms redispatch=${result.cutToRedispatchMs ?? "-"} ms takeover=${result.takeoverMs ?? "-"} ms cut->completed=${result.cutToCompletedMs ?? "-"} ms ` +
            `restore->completed=${result.restoreToCompletedMs ?? "-"} ms restore->fenced=${result.restoreToFencedMs ?? "-"} ms restore->quiesced=${result.restoreToQuiescedMs ?? "-"} ms ` +
            `victim model call=${result.victimModelCall} cut->victim stopped=${result.cutToVictimStoppedMs ?? "-"} ms${result.victimStoppedBeforeRestore ? " (before the restore)" : ""}`,
        );
      }
    }
    // The general invariants over everything the scenario sent.
    const checker = new InvariantChecker(admin, record, timeline, cluster.ledgerDir, {
      turnLeaseMs,
      sessionLeaseMs: 30_000,
    });
    await checker.checkStuck(0, true);
    const stats = await checker.checkFinal();
    const failures = results.filter((result) => result.failures.length > 0).length;
    const summary = {
      scenario: "netcut",
      turnLeaseMs,
      cases: results,
      stats,
      violations: checker.violations.map((violation) => ({
        invariant: violation.invariant,
        kind: violation.kind,
        key: violation.key,
        detail: violation.detail,
      })),
      recovery: summarizeRecovery(results),
    };
    writeFileSync(join(options.runDir, "netcut.json"), JSON.stringify(summary, null, 2));
    console.log(
      JSON.stringify(
        { recovery: summary.recovery, stats, violations: summary.violations },
        null,
        2,
      ),
    );
    const ok = failures === 0 && checker.violations.length === 0;
    console.log(
      ok
        ? "PASS: network cut"
        : `FAIL: ${failures} cases failed, ${checker.violations.length} violations`,
    );
    return ok ? 0 : 1;
  } finally {
    await victim.stop().catch(() => undefined);
  }
}

function summarizeRecovery(results: NetworkCutResult[]) {
  const stat = (values: Array<number | null>) => {
    const list = values.filter((value): value is number => value !== null).sort((a, b) => a - b);
    if (list.length === 0) return null;
    return {
      n: list.length,
      min: list[0],
      median: list[Math.floor(list.length / 2)],
      max: list[list.length - 1],
    };
  };
  const short = results.filter((result) => result.case === "short");
  const recovered = (cases: NetworkCutResult[]) => ({
    cutToLostMs: stat(cases.map((result) => result.cutToLostMs)),
    cutToRedispatchMs: stat(cases.map((result) => result.cutToRedispatchMs)),
    takeoverMs: stat(cases.map((result) => result.takeoverMs)),
    cutToCompletedMs: stat(cases.map((result) => result.cutToCompletedMs)),
    restoreToFencedMs: stat(cases.map((result) => result.restoreToFencedMs)),
    restoreToQuiescedMs: stat(cases.map((result) => result.restoreToQuiescedMs)),
    cutToVictimStoppedMs: stat(cases.map((result) => result.cutToVictimStoppedMs)),
    victimStoppedBeforeRestore: cases.filter((result) => result.victimStoppedBeforeRestore).length,
    cases: cases.length,
  });
  return {
    short: { restoreToCompletedMs: stat(short.map((result) => result.restoreToCompletedMs)) },
    long: recovered(results.filter((result) => result.case === "long")),
    zombie: recovered(results.filter((result) => result.case === "zombie")),
  };
}

async function runCase(
  options: NetworkCutOptions,
  context: {
    iteration: number;
    which: CutCase;
    method: CutMethod;
    victim: Victim;
    rescuer: ManagedProcess;
    client: ApiClient;
    record: WorkloadRecord;
  },
): Promise<NetworkCutResult> {
  const { cluster, admin, timeline, turnLeaseMs } = options;
  const { iteration, which, method, victim, rescuer, client, record } = context;
  const cutMs = which === "short" ? Math.floor(turnLeaseMs * 0.4) : turnLeaseMs * 3;
  const key = `nc${iteration}${which[0]}.1`;
  const directive: FaultDirective = {
    key,
    // Still streaming through a short cut and through a zombie's whole cut;
    // finished, unsent, during a long one.
    ms: which === "long" ? turnLeaseMs + 10_000 : cutMs + 15_000,
    kind: "plain",
    waitSeconds: 0,
  };
  const failures: string[] = [];
  timeline.record("netcut.case", { iteration, case: which, method, key, cutMs });
  // The turn must land on the victim: hold the rescuer.
  cluster.signal(rescuer, "SIGSTOP");
  const session: ActorSession = {
    key: `nc${iteration}${which[0]}`,
    id: null,
    workspaceId: client.workspaceId,
    createdAt: Date.now(),
    cancelled: false,
    pauses: [],
  };
  record.sessions.push(session);
  const message: SentMessage = {
    key,
    sessionKey: session.key,
    sessionId: null,
    directive,
    sentAt: Date.now(),
    outcome: "unknown",
  };
  record.messages.push(message);
  const created = await client.call("POST", "/sessions", {
    initialMessage: `${key} ${formatDirective(directive)}`,
    sandboxBackend: "none",
    tools: [{ id: "opengeni", kind: "mcp" }],
    idempotencyKey: `fault-netcut-${key}-${crypto.randomUUID()}`,
  });
  if (created.status >= 300) throw new Error(`session create failed: ${created.status}`);
  const sessionId = (created.body as { id: string }).id;
  session.id = sessionId;
  message.sessionId = sessionId;
  message.outcome = "accepted";
  const live = cluster.liveApis()[0]!;
  const stream = new StreamWatcher(
    `${cluster.apiBase(live)}/v1/workspaces/${client.workspaceId}/sessions/${sessionId}/events/stream`,
  );
  const ledgerCalls = (): LedgerEntry[] =>
    readLedger(cluster.ledgerDir).filter(
      (entry) => entry.key === key && entry.ev === "model.start",
    );
  const victimStart = await until(
    () => ledgerCalls().find((entry) => entry.proc === "turn-victim"),
    120_000,
  );
  if (!victimStart) {
    cluster.signal(rescuer, "SIGCONT");
    throw new Error(`the victim never started ${key}`);
  }
  // Mid-turn: a couple of seconds into the model stream.
  await Bun.sleep(2_000);
  const cutAt = Date.now();
  await victim.cut(method);
  timeline.record("netcut.cut", { key, method, cutMs });
  // A fault window for the invariant checker: the cut-off victim may keep
  // running its model call while the rescuer re-runs the turn (a zombie whose
  // writes must be fenced), so that overlap is expected, not double execution.
  const faultId = 1_000_000 + iteration * CUT_CASES.length + CUT_CASES.indexOf(which);
  timeline.record("fault.netcut", {
    id: faultId,
    target: "turn-victim",
    phase: "start",
    method,
    cutMs,
  });
  cluster.signal(rescuer, "SIGCONT");
  await Bun.sleep(cutMs);
  const restoreAt = Date.now();
  await victim.heal(method);
  timeline.record("netcut.restore", { key, method });
  timeline.record("fault.netcut", { id: faultId, target: "turn-victim", phase: "end" });

  type Turn = { id: string; status: string; finished_at: Date | null };
  const terminal = await until(
    async () => {
      const [turn] = await admin<Turn[]>`
      select id::text, status, finished_at from session_turns
      where session_id = ${sessionId}::uuid order by created_at limit 1`;
      return turn && turn.finished_at ? turn : null;
    },
    240_000,
    250,
  );
  const [turn] = terminal
    ? [terminal]
    : await admin<
        Turn[]
      >`select id::text, status, finished_at from session_turns where session_id = ${sessionId}::uuid order by created_at limit 1`;
  const completedAt = terminal?.finished_at?.getTime() ?? null;
  // Give the victim time to finish its call and try its late writes.
  const victimEnd = await until(
    () =>
      readLedger(cluster.ledgerDir).find(
        (entry) =>
          entry.nonce === victimStart.nonce &&
          (entry.ev === "model.end" || entry.ev === "model.abandon"),
      ),
    90_000,
    500,
  );
  // After a long cut the old attempt is settled once the coordinator records
  // its quiescence (after its late writes were rejected); the client keeps
  // following until then, so its last events are on the stream too.
  const victimQuiesced =
    which !== "short"
      ? await until(
          async () => {
            const [row] = await admin<Array<{ quiesced_at: Date | null }>>`
            select quiesced_at from session_turn_attempts
            where session_id = ${sessionId}::uuid and temporal_activity_id = ${victimStart.activityId ?? ""}`;
            return row?.quiesced_at ?? null;
          },
          180_000,
          500,
        )
      : null;
  await Bun.sleep(Math.max(5_000, turnLeaseMs / 2));
  await stream.stop();

  const attempts = await admin<
    Array<{ id: string; generation: number; outcome: string | null; activity_id: string | null }>
  >`select id::text, execution_generation::int as generation, outcome, temporal_activity_id as activity_id
    from session_turn_attempts where session_id = ${sessionId}::uuid order by execution_generation`;
  const calls = ledgerCalls();
  const procOf = (activityId: string | null) =>
    calls.find((call) => call.activityId && call.activityId === activityId)?.proc ?? null;
  const replies = await admin<
    Array<{ text: string; association: string | null; attempt_id: string | null; sequence: string }>
  >`
    select payload->>'text' as text, turn_association as association, turn_attempt_id::text as attempt_id, sequence::text
    from session_events where session_id = ${sessionId}::uuid and type = 'agent.message.completed'
      and payload->>'text' like ${`%ACK ${key} %`}`;
  const committed = replies.filter(
    (reply) => reply.association !== "late_rejected" && reply.association !== "duplicate",
  );
  const committedNonces = new Set(committed.map((reply) => /ACK \S+ (\S+)/u.exec(reply.text)?.[1]));
  const committedBy =
    committed.length > 0
      ? (calls.find((call) => call.nonce === /ACK \S+ (\S+)/u.exec(committed[0]!.text)?.[1])
          ?.proc ?? "unknown")
      : null;
  const victimAttempt = attempts.find((attempt) => attempt.activity_id === victimStart.activityId);
  // A late write is an event of the cut-off attempt committed as `current`
  // after the rescuing attempt's first event. Coordinator bookkeeping about
  // the old attempt (its quiescence receipt) has no association and is not
  // a write of the attempt; it is listed in lateEvents for the record.
  const late = victimAttempt
    ? await admin<
        Array<{ late_rejected: string; first_rejected: Date | null; late_current: string }>
      >`
        select count(*) filter (where turn_association = 'late_rejected')::text as late_rejected,
          min(created_at) filter (where turn_association = 'late_rejected') as first_rejected,
          count(*) filter (where turn_association = 'current'
            and sequence > coalesce((select min(e2.sequence) from session_events e2
              where e2.session_id = ${sessionId}::uuid and e2.turn_attempt_id is not null
                and e2.turn_attempt_id <> ${victimAttempt.id}::uuid), 9223372036854775807))::text as late_current
        from session_events where session_id = ${sessionId}::uuid and turn_attempt_id = ${victimAttempt.id}::uuid`
    : [];
  const lateEvents = victimAttempt
    ? await admin<
        Array<{ sequence: string; type: string; association: string | null; created_at: Date }>
      >`
        select sequence::text, type, turn_association as association, created_at
        from session_events where session_id = ${sessionId}::uuid and turn_attempt_id = ${victimAttempt.id}::uuid
          and sequence > coalesce((select min(e2.sequence) from session_events e2
            where e2.session_id = ${sessionId}::uuid and e2.turn_attempt_id is not null
              and e2.turn_attempt_id <> ${victimAttempt.id}::uuid), 9223372036854775807)
        order by sequence`
    : [];
  const lateRejected = Number(late[0]?.late_rejected ?? 0);
  const lateCurrent = Number(late[0]?.late_current ?? 0);
  const rescuerStart = calls.find((call) => call.proc === "turn-rescuer");
  const dispatches = await admin<
    Array<{ id: string; state: string; started_at: Date | null; finished_at: Date | null }>
  >`select id::text, state, started_at, finished_at from orchestrator_turn_dispatches
    where session_id = ${sessionId}::uuid order by queued_at`;
  const lostIndex = dispatches.findIndex((dispatch) => dispatch.state === "lost");
  const lost = lostIndex >= 0 ? dispatches[lostIndex] : undefined;
  const redispatch =
    lostIndex >= 0
      ? dispatches.slice(lostIndex + 1).find((dispatch) => dispatch.started_at)
      : undefined;

  // The client's view.
  const streamTurn = stream.events.filter(
    (event) => !turn || !event.turnId || event.turnId === turn.id,
  );
  const sequences = stream.events.map((event) => event.sequence);
  let gaps = 0;
  for (let index = 1; index < sequences.length; index += 1) {
    if (sequences[index]! <= sequences[index - 1]!) gaps += 1;
  }
  const streamReplies = streamTurn.filter(
    (event) => event.type === "agent.message.completed" && event.text?.includes(`ACK ${key} `),
  );
  const streamCompleted = streamTurn.filter((event) => event.type === "turn.completed").length;
  const zombieReplyVisible =
    which !== "short" &&
    streamReplies.some((event) => event.text?.includes(victimStart.nonce ?? "-")) &&
    committedBy !== "turn-victim";
  // Every committed event the database has is on the stream, in order. A
  // fenced attempt's late_rejected audit rows can land after the client
  // stopped following, so they do not count.
  const [dbMax] = await admin<Array<{ max: string | null }>>`
    select max(sequence)::text from session_events where session_id = ${sessionId}::uuid
      and (turn_association is null or turn_association = 'current')`;
  const streamEnded = sequences.length > 0 && Math.max(...sequences) >= Number(dbMax?.max ?? 0) - 0;

  if (!turn || turn.status !== "completed")
    failures.push(`turn ended ${turn?.status ?? "missing"}`);
  if (committedNonces.size !== 1) failures.push(`${committedNonces.size} committed replies`);
  if (lateCurrent > 0)
    failures.push(`${lateCurrent} late writes of the cut-off attempt were accepted`);
  if (which === "short") {
    if (attempts.length !== 1) failures.push(`short cut caused ${attempts.length} attempts`);
    if (committedBy !== "turn-victim")
      failures.push(`short cut: reply committed by ${committedBy}`);
  } else {
    if (attempts.length < 2) failures.push("long cut: the turn was not recovered");
    if (!victimQuiesced) failures.push("long cut: the cut-off attempt never quiesced");
    if (committedBy !== "turn-rescuer")
      failures.push(`long cut: reply committed by ${committedBy}`);
  }
  if (streamCompleted !== 1)
    failures.push(`client stream saw turn.completed ${streamCompleted} times`);
  if (streamReplies.length !== 1)
    failures.push(`client stream saw ${streamReplies.length} replies`);
  if (gaps > 0) failures.push(`client stream out of order ${gaps} times`);
  if (!streamEnded) failures.push("client stream did not reach the last event");
  if (zombieReplyVisible) failures.push("the cut-off worker's reply reached the client");

  const result: NetworkCutResult = {
    iteration,
    case: which,
    method,
    key,
    sessionId,
    turnId: turn?.id ?? null,
    cutMs,
    turnLeaseMs,
    turnStatus: turn?.status ?? null,
    attempts: attempts.map((attempt) => ({
      generation: attempt.generation,
      outcome: attempt.outcome,
      proc: procOf(attempt.activity_id),
    })),
    committedReplies: committedNonces.size,
    committedBy,
    victimModelCall: victimEnd ? (victimEnd.ev === "model.end" ? "end" : "abandon") : "open",
    lateRejectedEvents: lateRejected,
    lateCurrentWrites: lateCurrent,
    lateEvents: lateEvents.map((event) => ({
      sequence: Number(event.sequence),
      type: event.type,
      association: event.association,
      atMs: event.created_at.getTime() - restoreAt,
    })),
    stream: {
      turnCompleted: streamCompleted,
      replies: streamReplies.length,
      gaps,
      zombieReplyVisible,
      ended: streamEnded,
    },
    cutToLostMs: lost?.finished_at ? lost.finished_at.getTime() - cutAt : null,
    cutToRedispatchMs: redispatch?.started_at ? redispatch.started_at.getTime() - cutAt : null,
    takeoverMs: rescuerStart ? rescuerStart.t - cutAt : null,
    cutToCompletedMs: completedAt ? completedAt - cutAt : null,
    restoreToCompletedMs: completedAt ? completedAt - restoreAt : null,
    restoreToFencedMs: late[0]?.first_rejected
      ? late[0].first_rejected.getTime() - restoreAt
      : null,
    restoreToQuiescedMs: victimQuiesced ? victimQuiesced.getTime() - restoreAt : null,
    cutToVictimStoppedMs: victimEnd ? victimEnd.t - cutAt : null,
    victimStoppedBeforeRestore: victimEnd ? victimEnd.t < restoreAt : null,
    failures,
  };
  timeline.record("netcut.result", result as unknown as Record<string, unknown>);
  return result;
}
