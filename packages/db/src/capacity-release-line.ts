import { sql } from "drizzle-orm";
import { rawRows, type Database } from "./database";

/**
 * Ordered, paced release of parked turns (`capacity_release_lines`,
 * migration 2055), shared by every worker.
 *
 * A turn that waits for capacity takes a ticket, its place in a line, and
 * the line admits tickets in order at a pace: `admitted_through` tickets were
 * admitted by `advance_from`, after which the line moves at `base_rate` per
 * second. It holds that pace for a probe window and only then speeds up,
 * while nothing is refused: a released turn that finds no room after all
 * shows up within the window, so a burst never drains faster than the system
 * has shown it can take. A refusal of a ticket the current pace admitted
 * pauses the line for a while and halves the pace; refused turns take a new
 * ticket at the back. A pace that holds keeps speeding up as capacity grows.
 * Times come from the database clock, so workers with skewed clocks agree.
 *
 * Two kinds of line use it:
 *
 * - `sandbox:<backend>`: turns that could not get a sandbox because every
 *   host was full. Their tickets come with the refusal.
 * - `subscription:<provider>:<account>`: turns parked on a subscription pool
 *   whose capacity came back. A waiter takes its ticket when its check finds
 *   capacity; a released turn that the sandbox fleet refuses, or that finds
 *   the pool exhausted again, slows the line.
 *
 * An idle line (every ticket admitted) admits a new ticket at once and
 * restarts its pace, so a lone turn never waits on it.
 *
 * The line holds nothing: a turn admitted early (a person's new message ends
 * its wait) or never admitted (a row was lost) simply runs, and a missing row
 * admits everyone. Every change of pace is a compare-and-set on `revision`
 * in one statement, so no worker holds the row across a transaction. An
 * operator admits every ticket of a line (and leaves it idle) with `update
 * capacity_release_lines set admitted_through = issued_through, advance_from
 * = now() - interval '1 day', revision = revision + 1 where line = ...`; each
 * parked turn resumes at its next check, at most `maxHoldMs` later.
 */

export const CAPACITY_RELEASE_LINE = {
  /** How long the line stands still after a refusal. */
  pauseMs: 15_000,
  /** Slowest pace, tickets per second. */
  minRate: 0.1,
  /** Pace of a line that starts again after being idle. */
  initialRate: 0.5,
  /**
   * How long a pace holds before the line speeds up: long enough for a
   * released turn to be checked (a subscription waiter's timer spread),
   * claimed and, when there was no room after all, refused (the compute
   * control service waits for elastic capacity before it answers).
   */
  probeMs: 150_000,
  /** How fast the pace ramps up after the probe window, per second. */
  rampPerSecond: 0.1,
  /** Fastest pace. Refusals, not this ceiling, are what hold a line back. */
  maxRate: 20,
  /** Bounds of one parked turn's wait before it asks the line again. */
  minHoldMs: 2_000,
  maxHoldMs: 5 * 60_000,
  /** Compare-and-set tries of one change of pace before it gives up. */
  writeAttempts: 4,
} as const;

/** The turn metadata key of a turn parked in a sandbox line. */
export const SANDBOX_CAPACITY_WAIT_METADATA_KEY = "sandboxCapacityWaitV1";
/** The turn metadata key of a turn's ticket in its subscription pool's line. */
export const SUBSCRIPTION_CAPACITY_RELEASE_METADATA_KEY = "subscriptionCapacityReleaseV1";

/** Where a line stands: what was handed out, admitted, and its pace. */
export type CapacityReleaseLineState = {
  issuedThrough: number;
  admittedThrough: number;
  advanceFromMs: number;
  baseRate: number;
};

/** A change of pace: the line's new position and rate. */
export type CapacityReleasePace = Omit<CapacityReleaseLineState, "issuedThrough">;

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

const PROBE_SECONDS = CAPACITY_RELEASE_LINE.probeMs / 1000;

function rampSeconds(baseRate: number): number {
  return Math.max(
    0,
    (CAPACITY_RELEASE_LINE.maxRate - baseRate) / CAPACITY_RELEASE_LINE.rampPerSecond,
  );
}

/** Tickets admitted `seconds` into the ramp that follows the probe window. */
function rampAdmitted(seconds: number, baseRate: number): number {
  if (!(seconds > 0)) return 0;
  const ramp = CAPACITY_RELEASE_LINE.rampPerSecond;
  const t1 = rampSeconds(baseRate);
  if (seconds <= t1) return baseRate * seconds + (ramp * seconds * seconds) / 2;
  return baseRate * t1 + (ramp * t1 * t1) / 2 + CAPACITY_RELEASE_LINE.maxRate * (seconds - t1);
}

/** Tickets admitted `seconds` after the line started moving at `baseRate`. */
function admittedWithin(seconds: number, baseRate: number): number {
  if (!(seconds > 0)) return 0;
  if (seconds <= PROBE_SECONDS) return baseRate * seconds;
  return baseRate * PROBE_SECONDS + rampAdmitted(seconds - PROBE_SECONDS, baseRate);
}

/** Seconds after the line started moving until `count` tickets are admitted. */
function secondsToAdmit(count: number, baseRate: number): number {
  if (!(count > 0)) return 0;
  const probed = baseRate * PROBE_SECONDS;
  if (count <= probed) return count / baseRate;
  const rest = count - probed;
  const ramp = CAPACITY_RELEASE_LINE.rampPerSecond;
  const t1 = rampSeconds(baseRate);
  const byRampEnd = rampAdmitted(t1, baseRate);
  if (rest <= byRampEnd) {
    return PROBE_SECONDS + (-baseRate + Math.sqrt(baseRate * baseRate + 2 * ramp * rest)) / ramp;
  }
  return PROBE_SECONDS + t1 + (rest - byRampEnd) / CAPACITY_RELEASE_LINE.maxRate;
}

/** The last ticket the line admitted by `nowMs`. */
export function capacityReleaseAdmittedThrough(state: CapacityReleasePace, nowMs: number): number {
  const seconds = (nowMs - state.advanceFromMs) / 1000;
  return state.admittedThrough + Math.floor(admittedWithin(seconds, state.baseRate) + 1e-9);
}

/** The line's pace at `nowMs`, tickets per second. */
export function capacityReleaseRate(state: CapacityReleasePace, nowMs: number): number {
  const seconds = Math.max(0, (nowMs - state.advanceFromMs) / 1000 - PROBE_SECONDS);
  return Math.min(
    CAPACITY_RELEASE_LINE.maxRate,
    state.baseRate + CAPACITY_RELEASE_LINE.rampPerSecond * seconds,
  );
}

/** When the line admits `ticket` (epoch ms), unless a refusal pauses it first. */
export function capacityReleaseAdmitsAtMs(state: CapacityReleasePace, ticket: number): number {
  const ahead = ticket - state.admittedThrough;
  if (ahead <= 0) return state.advanceFromMs;
  return state.advanceFromMs + Math.ceil(secondsToAdmit(ahead, state.baseRate) * 1000);
}

/**
 * A line that starts again at the initial pace at `nowMs` with `ticket` just
 * admitted, as though it had started one slot earlier: it counts as admitted
 * by the new pace, so its refusal slows the line. Tickets handed out after it
 * wait their turn.
 */
function restartedAt(ticket: number, nowMs: number): CapacityReleasePace {
  return {
    admittedThrough: ticket - 1,
    advanceFromMs: nowMs - Math.ceil(1000 / CAPACITY_RELEASE_LINE.initialRate),
    baseRate: CAPACITY_RELEASE_LINE.initialRate,
  };
}

/**
 * The pace once `ticket` was just handed out (`state.issuedThrough` includes
 * it and any handed out concurrently), or null when it stays as it is. A
 * line with room to spare beyond every ticket handed out has been idle: it
 * admits this ticket as the new pace's first and restarts at the initial
 * pace, so the credit an idle line builds up never lets a burst through:
 * tickets handed out alongside it wait. A line that is moving (at most the
 * newest ticket's own slot free) or has tickets waiting keeps going, and the
 * ticket waits its turn. Only the issuer that restarts the line treats its
 * ticket as admitted before the restart is written, so no turn already
 * released is moved back.
 */
export function capacityReleaseAfterIssue(
  state: CapacityReleaseLineState,
  ticket: number,
  nowMs: number,
): CapacityReleasePace | null {
  if (capacityReleaseAdmittedThrough(state, nowMs) <= state.issuedThrough) return null;
  return restartedAt(Math.min(ticket, state.issuedThrough), nowMs);
}

/** Whether every ticket handed out has been admitted by `nowMs`. */
export function capacityReleaseIdle(state: CapacityReleaseLineState, nowMs: number): boolean {
  return capacityReleaseAdmittedThrough(state, nowMs) >= state.issuedThrough;
}

/**
 * Whether a refusal of `ticket` at `nowMs` is news about the line's current
 * pace: the pace admitted it since the line last changed. A ticket the line
 * has not reached, or one an earlier pace admitted (that pace already
 * answered for it), says nothing new.
 */
export function capacityReleaseRefusalCounts(
  state: CapacityReleasePace,
  ticket: number,
  nowMs: number,
): boolean {
  return ticket > state.admittedThrough && ticket <= capacityReleaseAdmittedThrough(state, nowMs);
}

/**
 * The pace after a refusal that counts at `nowMs`, keeping tickets up to
 * `through` waiting, or null when the line already stands still from an
 * earlier refusal (a burst of refusals slows it once). It pauses and halves
 * its pace; a line that had been idle restarts at the initial pace instead.
 */
export function capacityReleaseSlowed(
  state: CapacityReleaseLineState,
  through: number,
  nowMs: number,
): CapacityReleasePace | null {
  if (state.advanceFromMs >= nowMs + CAPACITY_RELEASE_LINE.pauseMs / 2) return null;
  const admitted = capacityReleaseAdmittedThrough(state, nowMs);
  return {
    admittedThrough: Math.max(0, Math.min(admitted, through)),
    advanceFromMs: nowMs + CAPACITY_RELEASE_LINE.pauseMs,
    baseRate:
      admitted >= through
        ? CAPACITY_RELEASE_LINE.initialRate
        : Math.max(CAPACITY_RELEASE_LINE.minRate, capacityReleaseRate(state, nowMs) / 2),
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
  issued_through: string | number | null;
  admitted_through: string | number | null;
  advance_from: Date | string | null;
  base_rate: string | number | null;
  revision: string | number | null;
  now: Date | string;
};

type LineRead = {
  state: CapacityReleaseLineState | null;
  revision: number;
  nowMs: number;
};

function asMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

/** A line row as read (null fields when the line has no row). */
export function capacityReleaseLineRead(row: LineRow): LineRead {
  const nowMs = asMs(row.now);
  if (row.issued_through === null || row.advance_from === null) {
    return { state: null, revision: 0, nowMs };
  }
  const state = {
    issuedThrough: Number(row.issued_through),
    admittedThrough: Number(row.admitted_through),
    advanceFromMs: asMs(row.advance_from),
    baseRate: Number(row.base_rate),
  };
  const valid =
    Number.isSafeInteger(state.issuedThrough) &&
    Number.isSafeInteger(state.admittedThrough) &&
    Number.isFinite(state.advanceFromMs) &&
    state.baseRate > 0;
  return { state: valid ? state : null, revision: Number(row.revision ?? 0), nowMs };
}

/** The columns a line read selects, for a query that joins `capacity_release_lines` as `l`. */
export const CAPACITY_RELEASE_LINE_READ_COLUMNS = sql`l.issued_through, l.admitted_through,
  l.advance_from, l.base_rate, l.revision, clock_timestamp() as now`;

/** One statement, no lock; a line without a row reads as null with the clock. */
async function readLine(db: Pick<Database, "execute">, line: string): Promise<LineRead> {
  const [row] = await rawRows<LineRow>(
    db,
    sql`select ${CAPACITY_RELEASE_LINE_READ_COLUMNS}
      from (select 1) clock
      left join capacity_release_lines l on l.line = ${line}`,
  );
  return capacityReleaseLineRead(row!);
}

/**
 * Hand out the next ticket in one statement (creating the line idle when it
 * has no row, so its first ticket goes straight through), returning the
 * line as it stood with that ticket issued.
 */
async function issueTicket(
  db: Pick<Database, "execute">,
  line: string,
): Promise<{ ticket: number; read: LineRead & { state: CapacityReleaseLineState } }> {
  const [row] = await rawRows<LineRow>(
    db,
    sql`insert into capacity_release_lines as l
        (line, issued_through, admitted_through, advance_from, base_rate, revision, updated_at)
      values (${line}, 1, 0, clock_timestamp() - interval '1 day',
        ${CAPACITY_RELEASE_LINE.initialRate}, 0, clock_timestamp())
      on conflict (line) do update set
        issued_through = l.issued_through + 1,
        updated_at = excluded.updated_at
      returning ${CAPACITY_RELEASE_LINE_READ_COLUMNS}`,
  );
  const read = capacityReleaseLineRead(row!);
  if (!read.state) throw new Error("Capacity release line could not be read");
  return {
    ticket: read.state.issuedThrough,
    read: read as LineRead & { state: CapacityReleaseLineState },
  };
}

/**
 * Apply a change of pace computed from `read`, in one compare-and-set
 * statement; on a concurrent change, read again and let `decide` look at the
 * line as it now stands. Returns the pace the line ends with (best known).
 */
async function changePace(
  db: Pick<Database, "execute">,
  line: string,
  read: LineRead,
  decide: (read: LineRead & { state: CapacityReleaseLineState }) => CapacityReleasePace | null,
): Promise<{ pace: CapacityReleasePace | null; nowMs: number }> {
  let current = read;
  for (let attempt = 0; attempt < CAPACITY_RELEASE_LINE.writeAttempts; attempt += 1) {
    if (!current.state) return { pace: null, nowMs: current.nowMs };
    const next = decide(current as LineRead & { state: CapacityReleaseLineState });
    if (!next) return { pace: current.state, nowMs: current.nowMs };
    const [written] = await rawRows<{ revision: string | number }>(
      db,
      sql`update capacity_release_lines
        set admitted_through = ${Math.max(0, Math.floor(next.admittedThrough))},
            advance_from = to_timestamp(${next.advanceFromMs}::double precision / 1000),
            base_rate = ${next.baseRate},
            revision = revision + 1,
            updated_at = clock_timestamp()
        where line = ${line} and revision = ${current.revision}
        returning revision`,
    );
    if (written) return { pace: next, nowMs: current.nowMs };
    current = await readLine(db, line);
  }
  return { pace: current.state, nowMs: current.nowMs };
}

/**
 * Whether the line has admitted `ticket`, and when it will when not. A line
 * with no row admits every ticket.
 */
export async function readCapacityReleaseAdmission(
  db: Pick<Database, "execute">,
  input: { line: string; ticket: number },
): Promise<{ admitted: boolean; admitAtMs: number; nowMs: number }> {
  return capacityReleaseAdmission(await readLine(db, input.line), input.ticket);
}

/** Whether a line as read has admitted `ticket`, and when it will when not. */
export function capacityReleaseAdmission(
  read: LineRead,
  ticket: number,
): { admitted: boolean; admitAtMs: number; nowMs: number } {
  const { state, nowMs } = read;
  if (!state || ticket <= capacityReleaseAdmittedThrough(state, nowMs)) {
    return { admitted: true, admitAtMs: nowMs, nowMs };
  }
  return { admitted: false, admitAtMs: capacityReleaseAdmitsAtMs(state, ticket), nowMs };
}

/**
 * A ticket for a turn that found capacity and joins `line` to be released:
 * admitted now when the line is idle or has reached it, otherwise when it
 * will be. Each statement commits on its own, so the line row is never held.
 */
export async function takeCapacityReleaseTicket(
  db: Pick<Database, "execute">,
  input: { line: string },
): Promise<{ ticket: number; admitted: boolean; admitAtMs: number; nowMs: number }> {
  if (!validCapacityReleaseLine(input.line)) throw new Error("Invalid capacity release line");
  const { ticket, read } = await issueTicket(db, input.line);
  const { pace, nowMs } = await changePace(db, input.line, read, (current) =>
    capacityReleaseAfterIssue(current.state, ticket, current.nowMs),
  );
  const admission = capacityReleaseAdmission(
    { state: pace ? { ...pace, issuedThrough: ticket } : null, revision: 0, nowMs },
    ticket,
  );
  return { ticket, ...admission };
}

/**
 * Record that a turn found no room (a full sandbox fleet), and give it its
 * place. A turn still holding a ticket the line has not reached keeps it. Any
 * other turn takes a new ticket at the back. The line pauses and slows when
 * the refusal is news: the current pace admitted the refused ticket
 * (`capacityReleaseRefusalCounts`), or the line had nothing waiting, so the
 * fleet filled while it was idle. A refusal of a brand-new turn behind a
 * moving line changes nothing. Returns the ticket and how long the turn
 * holds before it asks the line again.
 */
export async function recordCapacityReleaseRefusal(
  db: Pick<Database, "execute">,
  input: { line: string; ticket?: number | undefined },
): Promise<{ ticket: number; holdMs: number }> {
  if (!validCapacityReleaseLine(input.line)) throw new Error("Invalid capacity release line");
  const held = validTicket(input.ticket) ? input.ticket : undefined;
  const seen = await readLine(db, input.line);
  if (held !== undefined && seen.state) {
    const admission = capacityReleaseAdmission(seen, held);
    if (!admission.admitted) {
      return { ticket: held, holdMs: capacityReleaseHoldMs(admission.admitAtMs, seen.nowMs) };
    }
  }
  const counts =
    !seen.state ||
    capacityReleaseIdle(seen.state, seen.nowMs) ||
    (held !== undefined && capacityReleaseRefusalCounts(seen.state, held, seen.nowMs));
  const { ticket, read } = await issueTicket(db, input.line);
  // The refused turn's new ticket waits: the line slows when the refusal
  // counts, and never lets it straight through on credit. Tickets handed out
  // since this turn looked (refused alongside it) wait with it.
  const through = Math.min(ticket - 1, seen.state?.issuedThrough ?? 0);
  const { pace, nowMs } = await changePace(db, input.line, read, (current) =>
    counts || ticket <= capacityReleaseAdmittedThrough(current.state, current.nowMs)
      ? capacityReleaseSlowed(current.state, through, current.nowMs)
      : null,
  );
  const admitAtMs = pace ? capacityReleaseAdmitsAtMs(pace, ticket) : nowMs;
  return { ticket, holdMs: capacityReleaseHoldMs(admitAtMs, nowMs) };
}

/**
 * A turn the line released with `ticket` found no room after all (the
 * sandbox fleet refused it, or its pool ran out again): slow the line when
 * the refusal counts. The turn's own ticket is spent; it does not rejoin.
 */
export async function slowCapacityReleaseLine(
  db: Pick<Database, "execute">,
  input: { line: string; ticket: number },
): Promise<void> {
  if (!validCapacityReleaseLine(input.line) || !validTicket(input.ticket)) return;
  const seen = await readLine(db, input.line);
  if (!seen.state || !capacityReleaseRefusalCounts(seen.state, input.ticket, seen.nowMs)) return;
  await changePace(db, input.line, seen, (current) =>
    capacityReleaseRefusalCounts(current.state, input.ticket, current.nowMs)
      ? capacityReleaseSlowed(current.state, current.state.issuedThrough, current.nowMs)
      : null,
  );
}
