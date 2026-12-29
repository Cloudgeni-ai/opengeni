/**
 * What a results directory knows about its runs beyond their records:
 * `ledger.jsonl` notes every run before it acts, so a crash can't hide a chat
 * that spent money or an object that was left in a test account, and the
 * spend limit counts both.
 */
import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, readFileSync, truncateSync } from "node:fs";
import { join } from "node:path";
import type { SessionEvent } from "./api";
import { openTurns, type Settled } from "./drive";
import { clock, doubtUntil, type Cleanup } from "./fixtures";
import type { Receipts, RunRecord } from "./types";

export type Charge = NonNullable<RunRecord["charge"]>;

export type LedgerStart = {
  type: "start";
  runId: string;
  at: string;
  caseId: string;
  model: string;
  effort: string;
  repeat: number;
  /** The Opengeni deployment the chat runs on. */
  apiUrl: string;
  workspaceId: string;
  fixture?: string;
  /** The test containers (never credentials) the fixture works in, by variable. */
  targets?: Record<string, string>;
};

export type LedgerEntry =
  | LedgerStart
  /** Written just before the chat is created: from here on it may exist. */
  | { type: "creating"; runId: string }
  | { type: "session"; runId: string; sessionId: string }
  | { type: "var"; runId: string; name: string; value: string }
  /** The latest outcome counts, over the one in the run's record. */
  | { type: "cleanup"; runId: string; ok: boolean; detail: string; charge?: Charge };

export type LedgerRun = {
  start: LedgerStart;
  creating: boolean;
  sessionId: string | null;
  vars: Record<string, string>;
  cleanup: (Cleanup & { charge?: Charge }) | null;
};

const ledgerFile = (outDir: string) => join(outDir, "ledger.jsonl");
const resultsFile = (outDir: string) => join(outDir, "results.jsonl");

/** One line of a JSON-lines file; `value` undefined when it can't be read. */
export type JsonLine<T> = { raw: string; value?: T };

export function readLines<T>(file: string): JsonLine<T>[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((raw) => raw.trim())
    .map((raw) => {
      try {
        return { raw, value: JSON.parse(raw) as T };
      } catch {
        return { raw };
      }
    });
}

export function append(outDir: string, entry: LedgerEntry): void {
  appendFileSync(ledgerFile(outDir), `${JSON.stringify(entry)}\n`);
}

/** `strict` refuses a damaged ledger; a report of a run in progress reads what is there. */
export function readLedger(outDir: string, strict = true): LedgerRun[] {
  const runs = new Map<string, LedgerRun>();
  for (const { raw, value: entry } of readLines<LedgerEntry>(ledgerFile(outDir))) {
    if (!entry) {
      if (!strict) continue;
      throw new Error(`${ledgerFile(outDir)} has an unreadable line: ${raw.slice(0, 80)}`);
    }
    if (entry.type === "start") {
      runs.set(entry.runId, {
        start: entry,
        creating: false,
        sessionId: null,
        vars: {},
        cleanup: null,
      });
      continue;
    }
    const run = runs.get(entry.runId);
    if (!run) continue;
    if (entry.type === "creating") run.creating = true;
    if (entry.type === "session") run.sessionId = entry.sessionId;
    if (entry.type === "var") run.vars[entry.name] = entry.value;
    if (entry.type === "cleanup") {
      const charge = entry.charge ?? run.cleanup?.charge;
      run.cleanup = { ok: entry.ok, detail: entry.detail, ...(charge ? { charge } : {}) };
    }
  }
  return [...runs.values()];
}

/** End a file on a whole line after a crash. `cut` drops a half-written last line. */
function heal(file: string, cut: boolean): void {
  if (!existsSync(file)) return;
  const bytes = readFileSync(file);
  if (bytes.length === 0 || bytes.at(-1) === 0x0a) return;
  const start = bytes.lastIndexOf(0x0a) + 1;
  let whole = true;
  try {
    JSON.parse(bytes.subarray(start).toString("utf8"));
  } catch {
    whole = false;
  }
  if (whole || !cut) appendFileSync(file, "\n");
  else truncateSync(file, start);
}

/**
 * Holds the directory for one command at a time and mends what a crash left.
 * The lock is a SQLite write transaction, so the operating system releases it
 * when the process ends. Returns the release.
 */
export function lockDirectory(outDir: string): () => void {
  mkdirSync(outDir, { recursive: true });
  const db = new Database(join(outDir, "run.lock"), { create: true });
  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
  } catch (error) {
    db.close();
    if ((error as { code?: string }).code === "SQLITE_BUSY")
      throw new Error(`${outDir} is in use by another eval run`, { cause: error });
    throw error;
  }
  // A ledger line is written before what it announces, so a torn one never
  // happened. A torn record's run is still in the ledger, when there is one.
  heal(resultsFile(outDir), existsSync(ledgerFile(outDir)));
  heal(ledgerFile(outDir), true);
  return () => {
    db.exec("ROLLBACK");
    db.close();
  };
}

const fields = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

/** The credits a recorded model response cost, or null when that can't be read. */
function responseMicros(payload: Record<string, unknown>): number | null {
  const settlement = fields(payload.settlement);
  const charges = fields(settlement.charges);
  const known = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (settlement.version !== 1) return null;
  // A customer's own key costs only the platform fee.
  if (settlement.chargesOpenGeniCredits === false)
    return charges.byokPlatformFeeMicros === undefined || charges.byokPlatformFeeMicros === null
      ? 0
      : known(charges.byokPlatformFeeMicros);
  if (settlement.chargesOpenGeniCredits !== true) return null;
  const model = known(charges.creditCostMicros);
  const search = charges.hostedWebSearch ? known(fields(charges.hostedWebSearch).creditMicros) : 0;
  return model === null || search === null ? null : model + search;
}

/**
 * Model responses that arrived after their turn had ended (a stopped turn's
 * last one, usually). They are charged, but the turn's own total misses them.
 */
function lateMicros(events: readonly SessionEvent[]): number | null {
  const ends = lastEnds(events);
  const key = (event: SessionEvent, payload: Record<string, unknown>) =>
    `${event.turnId}:${String(payload.sourceKey)}`;
  const counted = new Set(
    events
      .filter((event) => event.type === "agent.model.usage")
      .map((event) => key(event, fields(event.payload))),
  );
  let total = 0;
  for (const event of events) {
    if (event.type !== "turn.event.rejected_late") continue;
    const { rejectedType, rejectedPayload } = fields(event.payload);
    if (rejectedType !== "agent.model.usage") continue;
    if (event.sequence < (ends.get(event.turnId ?? "")?.sequence ?? 0)) continue;
    const payload = fields(rejectedPayload);
    if (typeof payload.sourceKey !== "string") return null;
    if (counted.has(key(event, payload))) continue;
    counted.add(key(event, payload));
    const micros = responseMicros(payload);
    if (micros === null) return null;
    total += micros;
  }
  return total;
}

/** Each turn's latest end, which carries the total charged until then. */
function lastEnds(events: readonly SessionEvent[]): Map<string, SessionEvent> {
  const ends = new Map<string, SessionEvent>();
  for (const event of events)
    if (/^turn\.(completed|failed|cancelled|superseded)$/.test(event.type))
      ends.set(event.turnId ?? "", event);
  return ends;
}

/** What a chat was billed, or why that isn't known. An unknown charge is never taken as 0. */
export function chargeOf(
  events: readonly SessionEvent[],
  usage: Receipts["usage"],
  settled: Settled,
  complete: boolean,
): Charge {
  const unknown = (reason: string): Charge => ({ micros: null, reason });
  if (settled === "gone") return unknown("the chat no longer exists");
  if (settled === "running") return unknown("the chat was not confirmed stopped");
  if (!complete) return unknown("its events were cut short or trimmed");
  const open = openTurns(events).length;
  if (open > 0) return unknown(`${open} turn(s) never reported their end`);
  if (usage.unpricedTurns > 0) return unknown(`${usage.unpricedTurns} turn(s) have no price`);
  for (const end of lastEnds(events).values()) {
    const until = end.type === "turn.cancelled" ? doubtUntil(end.createdAt) : null;
    if (until)
      return unknown(
        `a stopped turn may still be charged until ${clock(until)}; \`cleanup\` settles it after that`,
      );
  }
  const late = lateMicros(events);
  if (late === null) return unknown("a late model response has no readable price");
  return { micros: (usage.costMicros ?? 0) + late };
}

/** The sum, or the first charge that isn't known. */
export function totalCharge(charges: readonly Charge[]): Charge {
  return (
    charges.find((charge) => charge.micros === null) ?? {
      micros: charges.reduce((sum, charge) => sum + charge.micros!, 0),
    }
  );
}

/** A record's charge, including records from before charges were recorded. */
function recordCharge(record: RunRecord): Charge {
  if (record.charge) return record.charge;
  return record.sessionId && record.usage.unpricedTurns === 0 && record.usage.costMicros !== null
    ? { micros: record.usage.costMicros }
    : { micros: null, reason: "recorded without a charge" };
}

/**
 * The spend limit: Opengeni credits charged to every run in the directory. It
 * decides whether another chat may start; chats already running finish, so
 * the total can pass the limit by what those chats still cost.
 */
export class Budget {
  private micros = 0;
  private readonly unknown: string[] = [];

  constructor(
    readonly limitMicros: number | null,
    outDir: string,
  ) {
    const overlay = new Map(readLedger(outDir).map((run) => [run.start.runId, run]));
    for (const { value: record } of readLines<RunRecord>(resultsFile(outDir))) {
      if (!record) {
        this.unknown.push("an unreadable line in results.jsonl");
        continue;
      }
      this.count(record.runId, overlay.get(record.runId)?.cleanup?.charge ?? recordCharge(record));
      overlay.delete(record.runId);
    }
    for (const [runId, run] of overlay) {
      if (run.creating)
        this.count(
          runId,
          run.cleanup?.charge ?? { micros: null, reason: "it was interrupted; run `cleanup`" },
        );
    }
  }

  private count(runId: string, charge: Charge): void {
    if (charge.micros === null) this.unknown.push(`run ${runId}: ${charge.reason ?? "unknown"}`);
    else this.micros += charge.micros;
  }

  add(record: RunRecord): void {
    this.count(record.runId, recordCharge(record));
  }

  /** Why no further chat may start, or null. */
  stop(): string | null {
    if (this.limitMicros === null) return null;
    if (this.unknown.length > 0)
      return `the spend so far isn't known (${this.unknown[0]}${this.unknown.length > 1 ? `, and ${this.unknown.length - 1} more` : ""})`;
    return this.micros >= this.limitMicros ? "the spend limit is reached" : null;
  }

  describe(): string {
    const known = `$${(this.micros / 1e6).toFixed(4)}`;
    const limit = this.limitMicros === null ? "" : ` of $${(this.limitMicros / 1e6).toFixed(2)}`;
    const more = this.unknown.length > 0 ? `, plus ${this.unknown.length} of unknown cost` : "";
    return `spent ${known}${limit} in credits${more}`;
  }
}

/** `--budget-usd`: a positive dollar amount, or an error. Never silently ignored. */
export function parseBudget(value: string | undefined): number | null {
  if (value === undefined) return null;
  const micros = /^\d+(\.\d+)?$/.test(value) ? Math.floor(Number(value) * 1e6) : 0;
  if (!(Number.isSafeInteger(micros) && micros > 0))
    throw new Error(`--budget-usd must be a positive dollar amount, not "${value}"`);
  return micros;
}
