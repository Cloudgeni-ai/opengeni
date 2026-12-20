import { sql } from "drizzle-orm";
import { rawRows, type Database } from "./database";

/**
 * Ordered, paced release of parked turns (`capacity_release_lines`,
 * migration 2055), shared by every worker.
 *
 * A turn that waits for capacity takes a ticket, its place in a line, and
 * the line admits tickets in order at a pace: `admitted_through` tickets were
 * admitted by `advance_from`, after which the pace starts at `base_rate` per
 * second and ramps up to a ceiling while nothing is refused. Each refusal (a
 * released turn found no room after all) pauses the line for a while, halves
 * the pace and puts the refused ticket first again. So a large backlog drains
 * at the pace the system shows it can take, never all at once, and a pace
 * that holds speeds up as capacity grows. Times come from the database clock,
 * so workers with skewed clocks agree.
 *
 * Two kinds of line use it:
 *
 * - `sandbox:<backend>`: turns that could not get a sandbox because every
 *   host was full. Their tickets come with the refusal.
 * - `subscription:<provider>:<account>`: turns parked on a subscription pool
 *   whose capacity came back. A waiter takes its ticket when its check first
 *   finds capacity, and a released turn the sandbox fleet then refuses counts
 *   as a refusal of this line too.
 *
 * An idle line (every ticket admitted) admits a new ticket at once and
 * restarts its pace, so a lone turn never waits on it.
 *
 * The line holds nothing: a turn admitted early (a person's new message ends
 * its wait) or never admitted (a row was lost) simply runs, and a missing row
 * admits everyone. An operator releases a whole line at once (every ticket
 * waiting, and the line idle again) with `update capacity_release_lines set
 * admitted_through = issued_through, advance_from = now() - interval '1 day'`.
 */

export const CAPACITY_RELEASE_LINE = {
  /** How long the line stands still after a refusal. */
  pauseMs: 15_000,
  /** Slowest pace, tickets per second. */
  minRate: 0.1,
  /** Pace of a line that starts (its first refusal, or a burst after idle). */
  initialRate: 0.5,
  /** Fastest pace. Refusals, not this ceiling, are what hold a line back. */
  maxRate: 20,
  /** How fast the pace ramps up while nothing is refused, per second. */
  rampPerSecond: 0.1,
  /** Bounds of one parked turn's wait before it asks the line again. */
  minHoldMs: 2_000,
  maxHoldMs: 5 * 60_000,
} as const;

/** The turn metadata key of a turn parked in a sandbox line. */
export const SANDBOX_CAPACITY_WAIT_METADATA_KEY = "sandboxCapacityWaitV1";
/** The turn metadata key of a turn's ticket in its subscription pool's line. */
export const SUBSCRIPTION_CAPACITY_RELEASE_METADATA_KEY = "subscriptionCapacityReleaseV1";

export type CapacityReleaseLineState = {
  admittedThrough: number;
  advanceFromMs: number;
  baseRate: number;
};

/** A turn parked because no sandbox host had room, written on the turn as it parks. */
export type SandboxCapacityWait = {
  version: 1;
  backend: string;
  ticket: number;
  /** The turn's execution generation when it parked: the next claim moves past it. */
  executionGeneration: number;
};

/**
 * A subscription-parked turn's ticket. Taken while it waits at generation
 * `executionGeneration`; the attempt its release starts runs one past it.
 */
export type SubscriptionCapacityRelease = {
  version: 1;
  line: string;
  ticket: number;
  executionGeneration: number;
};

const BACKEND_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const LINE_PATTERN = /^[a-z][a-z0-9_]{0,31}:[a-z0-9_.:-]{1,127}$/;

export function validSandboxCapacityBackend(backend: unknown): backend is string {
  return typeof backend === "string" && BACKEND_PATTERN.test(backend);
}

export function validCapacityReleaseLine(line: unknown): line is string {
  return typeof line === "string" && LINE_PATTERN.test(line);
}

/** The line of turns waiting for room in `backend`'s sandbox fleet. */
export function sandboxCapacityLine(backend: string): string {
  return `sandbox:${backend}`;
}

/** The line of turns waiting on one organization's pool of `provider`. */
export function subscriptionCapacityLine(provider: string, accountId: string): string {
  return `subscription:${provider}:${accountId.toLowerCase()}`;
}

function validTicket(ticket: unknown): ticket is number {
  return typeof ticket === "number" && Number.isSafeInteger(ticket) && ticket > 0;
}

function validGeneration(generation: unknown): generation is number {
  return typeof generation === "number" && Number.isSafeInteger(generation) && generation >= 0;
}

function metadataRecord(
  metadata: Record<string, unknown> | null | undefined,
  key: string,
): Record<string, unknown> | null {
  const value = metadata?.[key];
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function sandboxCapacityWaitFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
): SandboxCapacityWait | null {
  const wait = metadataRecord(metadata, SANDBOX_CAPACITY_WAIT_METADATA_KEY);
  if (
    !wait ||
    wait.version !== 1 ||
    !validSandboxCapacityBackend(wait.backend) ||
    !validTicket(wait.ticket) ||
    !validGeneration(wait.executionGeneration)
  ) {
    return null;
  }
  return {
    version: 1,
    backend: wait.backend,
    ticket: wait.ticket,
    executionGeneration: wait.executionGeneration,
  };
}

export function subscriptionCapacityReleaseFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
): SubscriptionCapacityRelease | null {
  const release = metadataRecord(metadata, SUBSCRIPTION_CAPACITY_RELEASE_METADATA_KEY);
  if (
    !release ||
    release.version !== 1 ||
    !validCapacityReleaseLine(release.line) ||
    !validTicket(release.ticket) ||
    !validGeneration(release.executionGeneration)
  ) {
    return null;
  }
  return {
    version: 1,
    line: release.line,
    ticket: release.ticket,
    executionGeneration: release.executionGeneration,
  };
}

function rampSeconds(baseRate: number): number {
  return Math.max(
    0,
    (CAPACITY_RELEASE_LINE.maxRate - baseRate) / CAPACITY_RELEASE_LINE.rampPerSecond,
  );
}

/** Tickets admitted `seconds` after the line started moving at `baseRate`. */
function admittedWithin(seconds: number, baseRate: number): number {
  if (!(seconds > 0)) return 0;
  const ramp = CAPACITY_RELEASE_LINE.rampPerSecond;
  const t1 = rampSeconds(baseRate);
  if (seconds <= t1) return baseRate * seconds + (ramp * seconds * seconds) / 2;
  return baseRate * t1 + (ramp * t1 * t1) / 2 + CAPACITY_RELEASE_LINE.maxRate * (seconds - t1);
}

/** Seconds after the line started moving until `count` tickets are admitted. */
function secondsToAdmit(count: number, baseRate: number): number {
  if (!(count > 0)) return 0;
  const ramp = CAPACITY_RELEASE_LINE.rampPerSecond;
  const t1 = rampSeconds(baseRate);
  const byRampEnd = admittedWithin(t1, baseRate);
  if (count <= byRampEnd) {
    return (-baseRate + Math.sqrt(baseRate * baseRate + 2 * ramp * count)) / ramp;
  }
  return t1 + (count - byRampEnd) / CAPACITY_RELEASE_LINE.maxRate;
}

/** The last ticket the line admitted by `nowMs`. */
export function capacityReleaseAdmittedThrough(
  state: CapacityReleaseLineState,
  nowMs: number,
): number {
  const seconds = (nowMs - state.advanceFromMs) / 1000;
  return state.admittedThrough + Math.floor(admittedWithin(seconds, state.baseRate) + 1e-9);
}

/** The line's pace at `nowMs`, tickets per second. */
export function capacityReleaseRate(state: CapacityReleaseLineState, nowMs: number): number {
  const seconds = Math.max(0, (nowMs - state.advanceFromMs) / 1000);
  return Math.min(
    CAPACITY_RELEASE_LINE.maxRate,
    state.baseRate + CAPACITY_RELEASE_LINE.rampPerSecond * seconds,
  );
}

/** When the line admits `ticket` (epoch ms), unless a refusal pauses it first. */
export function capacityReleaseAdmitsAtMs(state: CapacityReleaseLineState, ticket: number): number {
  const ahead = ticket - state.admittedThrough;
  if (ahead <= 0) return state.advanceFromMs;
  return state.advanceFromMs + Math.ceil(secondsToAdmit(ahead, state.baseRate) * 1000);
}

/**
 * The line once `ticket` is handed out at `nowMs`, or null when it stays as
 * it is. A line with room to spare beyond this ticket has been idle: it
 * admits the ticket at once and restarts at the initial pace, so the credit
 * an idle line builds up never lets a burst through all at once. A line that
 * is moving (at most this ticket's own slot free) or has tickets waiting
 * keeps going, and the ticket waits its turn.
 */
export function capacityReleaseAfterIssue(
  state: CapacityReleaseLineState | null,
  ticket: number,
  nowMs: number,
): CapacityReleaseLineState | null {
  if (state && capacityReleaseAdmittedThrough(state, nowMs) - (ticket - 1) <= 1) return null;
  return {
    admittedThrough: ticket,
    advanceFromMs: nowMs,
    baseRate: CAPACITY_RELEASE_LINE.initialRate,
  };
}

/**
 * The line after `ticket` was refused at `nowMs`, or null when it stays as
 * it is. A refused ticket the line had admitted (its turn found no room)
 * moves the line back to just before it, so it goes first again; tickets
 * admitted before it but not yet run wait with it. A ticket the line had not
 * reached keeps everything admitted so far. Either way the line pauses and
 * its pace halves. Refusals of tickets not yet admitted while the line
 * already stands still change nothing, so a burst of refusals writes the row
 * once. A long-idle line (everything admitted) restarts just before the
 * refused ticket.
 */
export function capacityReleaseAfterRefusal(
  state: CapacityReleaseLineState | null,
  ticket: number,
  nowMs: number,
): CapacityReleaseLineState | null {
  const advanceFromMs = nowMs + CAPACITY_RELEASE_LINE.pauseMs;
  if (!state) {
    return {
      admittedThrough: ticket - 1,
      advanceFromMs,
      baseRate: CAPACITY_RELEASE_LINE.initialRate,
    };
  }
  const admitted = capacityReleaseAdmittedThrough(state, nowMs);
  if (ticket > admitted && state.advanceFromMs >= nowMs + CAPACITY_RELEASE_LINE.pauseMs / 2) {
    return null;
  }
  return {
    admittedThrough: Math.max(0, Math.min(admitted, ticket - 1)),
    advanceFromMs,
    baseRate: Math.max(CAPACITY_RELEASE_LINE.minRate, capacityReleaseRate(state, nowMs) / 2),
  };
}

/** How long a parked turn waits before it asks again, within the hold bounds. */
export function capacityReleaseHoldMs(admitAtMs: number, nowMs: number): number {
  const wait = Math.ceil(admitAtMs - nowMs);
  return Math.min(
    CAPACITY_RELEASE_LINE.maxHoldMs,
    Math.max(CAPACITY_RELEASE_LINE.minHoldMs, Number.isFinite(wait) ? wait : 0),
  );
}

type LineRow = {
  issued_through: string | number;
  admitted_through: string | number;
  advance_from: Date | string;
  base_rate: string | number;
  now: Date | string;
};

function asMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

function stateOf(row: LineRow | undefined): CapacityReleaseLineState | null {
  if (!row) return null;
  const state = {
    admittedThrough: Number(row.admitted_through),
    advanceFromMs: asMs(row.advance_from),
    baseRate: Number(row.base_rate),
  };
  return Number.isSafeInteger(state.admittedThrough) &&
    Number.isFinite(state.advanceFromMs) &&
    state.baseRate > 0
    ? state
    : null;
}

async function readLine(
  db: Pick<Database, "execute">,
  line: string,
  lock: boolean,
): Promise<{
  state: CapacityReleaseLineState | null;
  issuedThrough: number;
  nowMs: number;
  exists: boolean;
}> {
  const rows = await rawRows<LineRow>(
    db,
    lock
      ? sql`select issued_through, admitted_through, advance_from, base_rate, clock_timestamp() as now
          from capacity_release_lines where line = ${line} for update`
      : sql`select issued_through, admitted_through, advance_from, base_rate, clock_timestamp() as now
          from capacity_release_lines where line = ${line}`,
  );
  if (rows[0]) {
    return {
      state: stateOf(rows[0]),
      issuedThrough: Number(rows[0].issued_through),
      nowMs: asMs(rows[0].now),
      exists: true,
    };
  }
  const [clock] = await rawRows<{ now: Date | string }>(db, sql`select clock_timestamp() as now`);
  return { state: null, issuedThrough: 0, nowMs: asMs(clock!.now), exists: false };
}

async function writeLine(
  db: Pick<Database, "execute">,
  line: string,
  issuedThrough: number,
  state: CapacityReleaseLineState,
): Promise<void> {
  await rawRows(
    db,
    sql`insert into capacity_release_lines
        (line, issued_through, admitted_through, advance_from, base_rate, updated_at)
      values (${line}, ${issuedThrough}, ${state.admittedThrough},
        to_timestamp(${state.advanceFromMs}::double precision / 1000), ${state.baseRate},
        clock_timestamp())
      on conflict (line) do update set
        issued_through = excluded.issued_through,
        admitted_through = excluded.admitted_through,
        advance_from = excluded.advance_from,
        base_rate = excluded.base_rate,
        updated_at = excluded.updated_at`,
  );
}

/**
 * Lock the line (creating it when missing, so concurrent first tickets
 * serialize on one row) and hand out the next ticket. Runs in the caller's
 * transaction; the row stays locked until it commits.
 */
async function issueTicketLocked(
  tx: Pick<Database, "execute">,
  line: string,
): Promise<{ ticket: number; state: CapacityReleaseLineState; nowMs: number }> {
  // A new line starts idle, so its first ticket goes straight through.
  await rawRows(
    tx,
    sql`insert into capacity_release_lines
        (line, issued_through, admitted_through, advance_from, base_rate, updated_at)
      values (${line}, 0, 0, clock_timestamp() - interval '1 day', ${CAPACITY_RELEASE_LINE.initialRate},
        clock_timestamp())
      on conflict (line) do nothing`,
  );
  const read = await readLine(tx, line, true);
  if (!read.exists) throw new Error("Capacity release line could not be read");
  const ticket = Math.max(read.issuedThrough, read.state?.admittedThrough ?? 0) + 1;
  const state = capacityReleaseAfterIssue(read.state, ticket, read.nowMs) ?? read.state!;
  await writeLine(tx, line, ticket, state);
  return { ticket, state, nowMs: read.nowMs };
}

/**
 * Whether the line has admitted `ticket`, and when it will when not. A line
 * with no row admits every ticket.
 */
export async function readCapacityReleaseAdmission(
  db: Pick<Database, "execute">,
  input: { line: string; ticket: number },
): Promise<{ admitted: boolean; admitAtMs: number; nowMs: number }> {
  const { state, nowMs } = await readLine(db, input.line, false);
  if (!state || input.ticket <= capacityReleaseAdmittedThrough(state, nowMs)) {
    return { admitted: true, admitAtMs: nowMs, nowMs };
  }
  return { admitted: false, admitAtMs: capacityReleaseAdmitsAtMs(state, input.ticket), nowMs };
}

/**
 * A ticket for a turn that found capacity and joins `line` to be released:
 * admitted now when the line is idle or has reached it, otherwise when it
 * will be. In its own short transaction, so the line row is never held
 * across the caller's work.
 */
export async function takeCapacityReleaseTicket(
  db: Database,
  input: { line: string },
): Promise<{ ticket: number; admitted: boolean; admitAtMs: number; nowMs: number }> {
  if (!validCapacityReleaseLine(input.line)) throw new Error("Invalid capacity release line");
  return await db.transaction(async (tx) => {
    const issued = await issueTicketLocked(tx as unknown as Database, input.line);
    const admitted = issued.ticket <= capacityReleaseAdmittedThrough(issued.state, issued.nowMs);
    return {
      ticket: issued.ticket,
      admitted,
      admitAtMs: admitted ? issued.nowMs : capacityReleaseAdmitsAtMs(issued.state, issued.ticket),
      nowMs: issued.nowMs,
    };
  });
}

/**
 * Record that a turn holding `ticket` in `line` (or about to join it) found
 * no room, and give it its place: the ticket it already held when it is the
 * same wait continuing, otherwise a new one at the back. Returns the ticket
 * and how long the turn holds before it asks the line again.
 */
export async function recordCapacityReleaseRefusal(
  db: Database,
  input: { line: string; ticket?: number | undefined },
): Promise<{ ticket: number; holdMs: number }> {
  if (!validCapacityReleaseLine(input.line)) throw new Error("Invalid capacity release line");
  const held = validTicket(input.ticket) ? input.ticket : undefined;
  if (held !== undefined) {
    // A refusal that changes nothing (the line already stands still before
    // this ticket) needs no row lock: a burst of refusals writes once.
    const seen = await readLine(db, input.line, false);
    if (seen.state && capacityReleaseAfterRefusal(seen.state, held, seen.nowMs) === null) {
      return {
        ticket: held,
        holdMs: capacityReleaseHoldMs(capacityReleaseAdmitsAtMs(seen.state, held), seen.nowMs),
      };
    }
  }
  return await db.transaction(async (tx) => {
    const scoped = tx as unknown as Database;
    let ticket: number;
    let state: CapacityReleaseLineState | null;
    let issuedThrough: number;
    let nowMs: number;
    if (held === undefined) {
      const issued = await issueTicketLocked(scoped, input.line);
      ticket = issued.ticket;
      state = issued.state;
      issuedThrough = issued.ticket;
      nowMs = issued.nowMs;
    } else {
      const read = await readLine(scoped, input.line, true);
      ticket = held;
      state = read.state;
      issuedThrough = Math.max(read.issuedThrough, held);
      nowMs = read.nowMs;
    }
    const next = capacityReleaseAfterRefusal(state, ticket, nowMs);
    if (next) await writeLine(scoped, input.line, issuedThrough, next);
    return {
      ticket,
      holdMs: capacityReleaseHoldMs(capacityReleaseAdmitsAtMs(next ?? state!, ticket), nowMs),
    };
  });
}
