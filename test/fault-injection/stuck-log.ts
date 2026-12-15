import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import type { TimelineEvent } from "./timeline";

/**
 * The engine's stuck-work checker (docs/postgres-orchestrator.md "Stuck
 * work"), observed from the outside: every case it finds is one log line
 * `Postgres orchestrator stuck work: kind=… action=… [reason=…]
 * overdue_ms=… persistent=… <ids>` in a worker's structured log.
 *
 * Each case is attributed to what could have caused it: a fault, a process
 * crash or a cutover flip (it restarts processes, killing those that do not
 * drain in time) active from a lookback before the item became overdue up to
 * the report; else a workspace move; else nothing. A repair with no fault to
 * blame happened in a fault-free window: the normal path (a move included)
 * left work stuck, which is a violation.
 * `action=none` with `reason=resolved` (the normal path got there first) is
 * counted but is not a repair.
 */

export type StuckCase = {
  at: number;
  proc: string;
  kind: string;
  action: string;
  reason?: string;
  overdueMs: number;
  persistent: boolean;
  ids: Record<string, string>;
};

/** Schedule entries that are normal operations: they never excuse a repair. */
const NOT_FAULTS = new Set(["workspace_move"]);

export type Cause = { type: string; id?: number; target?: string; from: number; to: number };

export type AttributedCase = StuckCase & {
  repair: boolean;
  cause: "fault" | "operation" | "none";
  blamed: Cause[];
};

const LINE =
  /Postgres orchestrator stuck work: kind=(\S+) action=(\S+)(?: reason=(\S+))? overdue_ms=(-?\d+) persistent=(true|false)(.*)$/u;

export function parseStuckLine(proc: string, line: string): StuckCase | null {
  if (!line.includes("Postgres orchestrator stuck work:")) return null;
  let message = line;
  let at = Number.NaN;
  try {
    const parsed = JSON.parse(line) as { timestamp?: string; message?: string };
    message = parsed.message ?? line;
    at = Date.parse(parsed.timestamp ?? "");
  } catch {
    // A plain log line: no timestamp.
  }
  const match = LINE.exec(message);
  if (!match) return null;
  const ids: Record<string, string> = {};
  for (const token of (match[6] ?? "").trim().split(/\s+/u)) {
    const eq = token.indexOf("=");
    if (eq > 0) ids[token.slice(0, eq)] = token.slice(eq + 1);
  }
  return {
    at: Number.isFinite(at) ? at : Date.now(),
    proc,
    kind: match[1]!,
    action: match[2]!,
    ...(match[3] ? { reason: match[3] } : {}),
    overdueMs: Number(match[4]),
    persistent: match[5] === "true",
    ids,
  };
}

/** Reads new stuck-work lines from the process logs (`<name>.log`) since the last scan. */
export class StuckLogScanner {
  private readonly offsets = new Map<string, number>();
  private readonly partial = new Map<string, string>();
  readonly cases: StuckCase[] = [];
  /** `Postgres orchestrator stuck-work check failed` lines (a check that could not run). */
  checkFailures = 0;

  constructor(private readonly logDir: string) {}

  scan(): StuckCase[] {
    const found: StuckCase[] = [];
    let files: string[] = [];
    try {
      files = readdirSync(this.logDir).filter((file) => file.endsWith(".log"));
    } catch {
      return found;
    }
    for (const file of files) {
      const path = join(this.logDir, file);
      const proc = file.slice(0, -".log".length);
      const offset = this.offsets.get(path) ?? 0;
      let size = 0;
      try {
        size = statSync(path).size;
      } catch {
        continue;
      }
      if (size <= offset) continue;
      const fd = openSync(path, "r");
      const buffer = Buffer.alloc(size - offset);
      try {
        readSync(fd, buffer, 0, buffer.length, offset);
      } finally {
        closeSync(fd);
      }
      this.offsets.set(path, size);
      const text = (this.partial.get(path) ?? "") + buffer.toString("utf8");
      const lines = text.split("\n");
      this.partial.set(path, lines.pop() ?? "");
      for (const line of lines) {
        if (line.includes("stuck-work check failed")) this.checkFailures += 1;
        const parsed = parseStuckLine(proc, line);
        if (parsed) found.push(parsed);
      }
    }
    this.cases.push(...found);
    return found;
  }
}

/**
 * Whether a stuck-work check is running right now: the elected checker holds
 * a transaction-level advisory lock on (hashtext('opengeni_orchestrator_stuck_work'),
 * hashtext(scope)) for the first seconds of every wall-clock minute. Probing
 * a few seconds into each minute shows the checker is alive without any
 * engine hook.
 */
export class StuckCheckerProbe {
  probes = 0;
  seen = 0;
  private running = true;
  private loop?: Promise<void>;

  constructor(private readonly query: () => Promise<number>) {}

  start(): void {
    this.loop = (async () => {
      while (this.running) {
        const wait = 60_000 - (Date.now() % 60_000) + 3_000;
        const until = Date.now() + wait;
        while (this.running && Date.now() < until)
          await Bun.sleep(Math.min(500, until - Date.now()));
        if (!this.running) break;
        try {
          const held = await this.query();
          this.probes += 1;
          if (held > 0) this.seen += 1;
        } catch {
          // The database may be cut off by a fault.
        }
      }
    })();
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
  }
}

/** Fault and operation windows from the timeline, and process crashes as instants. */
export function causeWindows(events: TimelineEvent[]): Cause[] {
  const open = new Map<number, TimelineEvent>();
  const causes: Cause[] = [];
  for (const event of events) {
    if (event.kind === "process.crash") {
      causes.push({ type: "crash", target: String(event.proc), from: event.t, to: event.t });
      continue;
    }
    if (!event.kind.startsWith("fault.") || typeof event.id !== "number") continue;
    if (event.phase === "start") open.set(event.id, event);
    if (event.phase === "end") {
      const start = open.get(event.id);
      if (!start) continue;
      open.delete(event.id);
      causes.push({
        type: start.kind.slice("fault.".length),
        id: event.id,
        target: String(start.target),
        from: start.t,
        to: event.t,
      });
    }
  }
  for (const start of open.values()) {
    causes.push({
      type: start.kind.slice("fault.".length),
      id: Number(start.id),
      target: String(start.target),
      from: start.t,
      to: Number.POSITIVE_INFINITY,
    });
  }
  return causes;
}

/**
 * Attribute each case: it became overdue at `at - overdueMs`; anything
 * active from `lookbackMs` before that up to the report can have caused it.
 */
export function attributeStuckCases(
  cases: StuckCase[],
  causes: Cause[],
  lookbackMs: number,
): AttributedCase[] {
  return cases.map((entry) => {
    const from = entry.at - Math.max(0, entry.overdueMs) - lookbackMs;
    const blamed = causes.filter((cause) => cause.from <= entry.at && cause.to >= from);
    const faults = blamed.filter((cause) => !NOT_FAULTS.has(cause.type));
    const repair = !(entry.action === "none" && entry.reason === "resolved");
    return {
      ...entry,
      repair,
      cause: faults.length > 0 ? "fault" : blamed.length > 0 ? "operation" : "none",
      blamed: blamed.slice(0, 8),
    };
  });
}

/** Counts for the run summary. */
export function summarizeStuckCases(cases: AttributedCase[]): Record<string, unknown> {
  const byKind: Record<string, number> = {};
  const byCause: Record<string, number> = { fault: 0, operation: 0, none: 0 };
  const blamedTypes: Record<string, number> = {};
  let repairs = 0;
  for (const entry of cases) {
    const key = `${entry.kind}/${entry.action}${entry.reason ? `/${entry.reason}` : ""}`;
    byKind[key] = (byKind[key] ?? 0) + 1;
    if (!entry.repair) continue;
    repairs += 1;
    byCause[entry.cause] = (byCause[entry.cause] ?? 0) + 1;
    for (const type of new Set(entry.blamed.map((cause) => cause.type))) {
      blamedTypes[type] = (blamedTypes[type] ?? 0) + 1;
    }
  }
  return {
    found: cases.length,
    repairs,
    byKind,
    repairsByCause: byCause,
    repairsBlamingFaultType: blamedTypes,
    repairsWithoutFault: cases
      .filter((entry) => entry.repair && entry.cause !== "fault")
      .map((entry) => ({ ...entry, at: new Date(entry.at).toISOString() })),
  };
}
