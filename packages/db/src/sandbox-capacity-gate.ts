import { sql } from "drizzle-orm";
import { rawRows, type Database } from "./database";

/**
 * The line of turns parked because no sandbox host had room
 * (`sandbox_capacity_gates`, migration 2054), one per sandbox backend and
 * shared by every worker.
 *
 * A turn that cannot get a sandbox because the fleet is full parks as
 * recovering with a ticket, its place in line. The gate admits tickets in
 * order at a pace: `admitted_through` tickets were admitted by
 * `advance_from`, after which the pace starts at `base_rate` per second and
 * ramps up to a ceiling. Each refusal pauses the line for a while and halves
 * the pace; while no turn is refused it ramps up again. So when the fleet is
 * full only a trickle of parked turns probes it, and when room frees up they
 * return in the order they were refused, never all at once. Times come from
 * the database clock, so workers with skewed clocks agree.
 *
 * The gate holds nothing: a turn admitted early (a person's new message ends
 * its wait) or never admitted (a row was lost) simply runs. A missing row
 * admits everyone.
 */

export const SANDBOX_CAPACITY_GATE = {
  /** How long the line stands still after a refusal. */
  pauseMs: 15_000,
  /** Slowest pace, tickets per second. */
  minRate: 0.1,
  /** Pace of a backend's first refusal. */
  initialRate: 0.5,
  /** Fastest pace. */
  maxRate: 5,
  /** How fast the pace ramps up while nothing is refused, per second. */
  rampPerSecond: 0.05,
  /** Bounds of one parked turn's wait before it asks the gate again. */
  minHoldMs: 2_000,
  maxHoldMs: 5 * 60_000,
} as const;

/** The turn metadata key of a turn parked in this line. */
export const SANDBOX_CAPACITY_WAIT_METADATA_KEY = "sandboxCapacityWaitV1";

export type SandboxCapacityGateState = {
  admittedThrough: number;
  advanceFromMs: number;
  baseRate: number;
};

/** A parked turn's place in line, written on the turn as it parks. */
export type SandboxCapacityWait = {
  version: 1;
  backend: string;
  ticket: number;
  /** The turn's execution generation when it parked: the next claim moves past it. */
  executionGeneration: number;
};

const BACKEND_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

export function validSandboxCapacityBackend(backend: unknown): backend is string {
  return typeof backend === "string" && BACKEND_PATTERN.test(backend);
}

function validTicket(ticket: unknown): ticket is number {
  return typeof ticket === "number" && Number.isSafeInteger(ticket) && ticket > 0;
}

export function sandboxCapacityWaitFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
): SandboxCapacityWait | null {
  const value = metadata?.[SANDBOX_CAPACITY_WAIT_METADATA_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const wait = value as Record<string, unknown>;
  if (
    wait.version !== 1 ||
    !validSandboxCapacityBackend(wait.backend) ||
    !validTicket(wait.ticket) ||
    !Number.isSafeInteger(wait.executionGeneration) ||
    (wait.executionGeneration as number) < 0
  ) {
    return null;
  }
  return {
    version: 1,
    backend: wait.backend,
    ticket: wait.ticket,
    executionGeneration: wait.executionGeneration as number,
  };
}

function rampSeconds(baseRate: number): number {
  return Math.max(
    0,
    (SANDBOX_CAPACITY_GATE.maxRate - baseRate) / SANDBOX_CAPACITY_GATE.rampPerSecond,
  );
}

/** Tickets admitted `seconds` after the line started moving at `baseRate`. */
function admittedWithin(seconds: number, baseRate: number): number {
  if (!(seconds > 0)) return 0;
  const ramp = SANDBOX_CAPACITY_GATE.rampPerSecond;
  const t1 = rampSeconds(baseRate);
  if (seconds <= t1) return baseRate * seconds + (ramp * seconds * seconds) / 2;
  return baseRate * t1 + (ramp * t1 * t1) / 2 + SANDBOX_CAPACITY_GATE.maxRate * (seconds - t1);
}

/** Seconds after the line started moving until `count` tickets are admitted. */
function secondsToAdmit(count: number, baseRate: number): number {
  if (!(count > 0)) return 0;
  const ramp = SANDBOX_CAPACITY_GATE.rampPerSecond;
  const t1 = rampSeconds(baseRate);
  const byRampEnd = admittedWithin(t1, baseRate);
  if (count <= byRampEnd) {
    return (-baseRate + Math.sqrt(baseRate * baseRate + 2 * ramp * count)) / ramp;
  }
  return t1 + (count - byRampEnd) / SANDBOX_CAPACITY_GATE.maxRate;
}

/** The last ticket the line admitted by `nowMs`. */
export function sandboxCapacityAdmittedThrough(
  state: SandboxCapacityGateState,
  nowMs: number,
): number {
  const seconds = (nowMs - state.advanceFromMs) / 1000;
  return state.admittedThrough + Math.floor(admittedWithin(seconds, state.baseRate) + 1e-9);
}

/** The line's pace at `nowMs`, tickets per second. */
export function sandboxCapacityRate(state: SandboxCapacityGateState, nowMs: number): number {
  const seconds = Math.max(0, (nowMs - state.advanceFromMs) / 1000);
  return Math.min(
    SANDBOX_CAPACITY_GATE.maxRate,
    state.baseRate + SANDBOX_CAPACITY_GATE.rampPerSecond * seconds,
  );
}

/** When the line admits `ticket` (epoch ms), unless another refusal pauses it first. */
export function sandboxCapacityAdmitsAtMs(state: SandboxCapacityGateState, ticket: number): number {
  const ahead = ticket - state.admittedThrough;
  if (ahead <= 0) return state.advanceFromMs;
  return state.advanceFromMs + Math.ceil(secondsToAdmit(ahead, state.baseRate) * 1000);
}

/**
 * The line after `ticket` was refused at `nowMs`, or null when it stays as
 * it is. A refused ticket the line had admitted (its probe found the fleet
 * full) moves the line back to just before it, so it goes first again;
 * tickets admitted before it but not yet run wait with it. A ticket the line
 * had not reached keeps everything admitted so far. Either way the line
 * pauses and its pace halves. Refusals of tickets not yet admitted while the
 * line already stands still change nothing, so a burst of new refusals
 * writes the row once. A long-idle line (everything admitted) restarts just
 * before the new ticket.
 */
export function sandboxCapacityGateAfterRefusal(
  state: SandboxCapacityGateState | null,
  ticket: number,
  nowMs: number,
): SandboxCapacityGateState | null {
  const advanceFromMs = nowMs + SANDBOX_CAPACITY_GATE.pauseMs;
  if (!state) {
    return {
      admittedThrough: ticket - 1,
      advanceFromMs,
      baseRate: SANDBOX_CAPACITY_GATE.initialRate,
    };
  }
  const admitted = sandboxCapacityAdmittedThrough(state, nowMs);
  if (ticket > admitted && state.advanceFromMs >= nowMs + SANDBOX_CAPACITY_GATE.pauseMs / 2) {
    return null;
  }
  return {
    admittedThrough: Math.max(0, Math.min(admitted, ticket - 1)),
    advanceFromMs,
    baseRate: Math.max(SANDBOX_CAPACITY_GATE.minRate, sandboxCapacityRate(state, nowMs) / 2),
  };
}

/** How long a parked turn waits before it asks again, within the hold bounds. */
export function sandboxCapacityHoldMs(admitAtMs: number, nowMs: number): number {
  const wait = Math.ceil(admitAtMs - nowMs);
  return Math.min(
    SANDBOX_CAPACITY_GATE.maxHoldMs,
    Math.max(SANDBOX_CAPACITY_GATE.minHoldMs, Number.isFinite(wait) ? wait : 0),
  );
}

type GateRow = {
  admitted_through: string | number;
  advance_from: Date | string;
  base_rate: string | number;
  now: Date | string;
};

function asMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

function stateOf(row: GateRow | undefined): SandboxCapacityGateState | null {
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

async function readGate(
  db: Database,
  backend: string,
  lock: boolean,
): Promise<{ state: SandboxCapacityGateState | null; nowMs: number }> {
  const rows = await rawRows<GateRow>(
    db,
    lock
      ? sql`select admitted_through, advance_from, base_rate, clock_timestamp() as now
          from sandbox_capacity_gates where backend = ${backend} for update`
      : sql`select admitted_through, advance_from, base_rate, clock_timestamp() as now
          from sandbox_capacity_gates where backend = ${backend}`,
  );
  if (rows[0]) return { state: stateOf(rows[0]), nowMs: asMs(rows[0].now) };
  const [clock] = await rawRows<{ now: Date | string }>(db, sql`select clock_timestamp() as now`);
  return { state: null, nowMs: asMs(clock!.now) };
}

/**
 * Whether the line has admitted `ticket`, and when it will when not. A
 * backend with no line admits every ticket.
 */
export async function readSandboxCapacityAdmission(
  db: Database,
  input: { backend: string; ticket: number },
): Promise<{ admitted: boolean; admitAtMs: number; nowMs: number }> {
  const { state, nowMs } = await readGate(db, input.backend, false);
  if (!state || input.ticket <= sandboxCapacityAdmittedThrough(state, nowMs)) {
    return { admitted: true, admitAtMs: nowMs, nowMs };
  }
  return { admitted: false, admitAtMs: sandboxCapacityAdmitsAtMs(state, input.ticket), nowMs };
}

/**
 * Record that a turn could not get a sandbox from `backend` because no host
 * had room, and give it its place in line: the ticket it already held when
 * it is the same wait continuing, otherwise a new one at the back. Returns
 * the ticket and how long the turn holds before it asks the gate again.
 */
export async function recordSandboxCapacityRefusal(
  db: Database,
  input: { backend: string; ticket?: number | undefined },
): Promise<{ ticket: number; holdMs: number }> {
  if (!validSandboxCapacityBackend(input.backend)) {
    throw new Error("Invalid sandbox capacity backend");
  }
  let ticket = input.ticket;
  if (!validTicket(ticket)) {
    const [row] = await rawRows<{ ticket: string | number }>(
      db,
      sql`select nextval('sandbox_capacity_wait_ticket_seq') as ticket`,
    );
    ticket = Number(row?.ticket);
    if (!validTicket(ticket)) throw new Error("Sandbox capacity ticket was not issued");
  }
  const held = ticket;
  const seen = await readGate(db, input.backend, false);
  if (seen.state && sandboxCapacityGateAfterRefusal(seen.state, held, seen.nowMs) === null) {
    return {
      ticket: held,
      holdMs: sandboxCapacityHoldMs(sandboxCapacityAdmitsAtMs(seen.state, held), seen.nowMs),
    };
  }
  return await db.transaction(async (tx) => {
    const scoped = tx as unknown as Database;
    let { state, nowMs } = await readGate(scoped, input.backend, true);
    if (!state) {
      const first = sandboxCapacityGateAfterRefusal(null, held, nowMs)!;
      const inserted = await rawRows<{ backend: string }>(
        scoped,
        sql`insert into sandbox_capacity_gates
            (backend, admitted_through, advance_from, base_rate, updated_at)
          values (${input.backend}, ${first.admittedThrough},
            to_timestamp(${first.advanceFromMs}::double precision / 1000), ${first.baseRate},
            clock_timestamp())
          on conflict (backend) do nothing
          returning backend`,
      );
      if (inserted.length > 0) {
        return {
          ticket: held,
          holdMs: sandboxCapacityHoldMs(sandboxCapacityAdmitsAtMs(first, held), nowMs),
        };
      }
      ({ state, nowMs } = await readGate(scoped, input.backend, true));
      if (!state) throw new Error("Sandbox capacity gate could not be read");
    }
    const next = sandboxCapacityGateAfterRefusal(state, held, nowMs);
    if (next) {
      await rawRows(
        scoped,
        sql`update sandbox_capacity_gates set
            admitted_through = ${next.admittedThrough},
            advance_from = to_timestamp(${next.advanceFromMs}::double precision / 1000),
            base_rate = ${next.baseRate},
            updated_at = clock_timestamp()
          where backend = ${input.backend}`,
      );
    }
    return {
      ticket: held,
      holdMs: sandboxCapacityHoldMs(sandboxCapacityAdmitsAtMs(next ?? state, held), nowMs),
    };
  });
}
