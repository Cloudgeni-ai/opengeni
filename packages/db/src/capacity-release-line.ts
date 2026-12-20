import { sql } from "drizzle-orm";
import { rawRows, type Database } from "./database";

/**
 * Ordered, paced release of parked turns (`capacity_release_lines`,
 * migration 2056), shared by every worker.
 *
 * A turn that waits for capacity takes a ticket, its place in a line, and
 * the line admits tickets in order at a pace: `admitted_through` tickets were
 * admitted by `advance_from`, after which the line moves at `base_rate` per
 * second. It holds that pace for a probe window and doubles it only when the
 * window passes with nothing refused: a released turn that finds no room
 * after all shows up within the window, so a pace never grows before the
 * system has shown it can take the one before. A refusal of a ticket the
 * current pace admitted pauses the line for a while and halves the pace;
 * refused turns take a new ticket at the back. A pace that holds keeps
 * doubling as capacity grows, up to the ceiling.
 * Times come from the database clock, so workers with skewed clocks agree.
 *
 * Two kinds of line use it:
 *
 * - `sandbox:<backend>` (and `sandbox:<backend>:large` for large sandboxes,
 *   which need more room than a standard one and must not hold it back):
 *   turns that could not get a sandbox because every host was full. Their
 *   tickets come with the refusal.
 * - `subscription:<provider>:<organization>`: turns parked on a subscription
 *   pool of that provider and organization whose capacity came back (one line
 *   per provider and organization). A waiter takes its ticket when its check finds
 *   capacity; a released turn that the sandbox fleet refuses, or that finds
 *   the pool exhausted again, slows the line.
 *
 * An idle line (every ticket admitted) admits a new ticket at once and
 * restarts its pace in the same statement, so a lone turn never waits on it
 * and a wave of tickets taken together lets only the first through. A ticket
 * newer than every ticket the line has handed out (its row was lost and
 * started over) is admitted.
 *
 * The line holds nothing: a turn admitted early (a person's new message ends
 * its wait) or never admitted (a row was lost) simply runs, and a missing row
 * admits everyone. Every change of pace is a compare-and-set on `revision`
 * in one statement, so no worker holds the row across a transaction. A
 * refusal that slows the line takes its ticket in that same statement, so no
 * worker ever sees the refused ticket admitted before the pause it brings. An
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
   * How long a pace holds before it doubles: long enough for a released turn
   * to be checked (a subscription waiter's timer spread, up to 60 s),
   * claimed and, when there was no room after all, refused (the compute
   * control service may wait up to 120 s for elastic capacity first).
   */
  probeMs: 180_000,
  /** Fastest pace. Refusals, not this ceiling, are what hold a line back. */
  maxRate: 20,
  /** Bounds of one parked turn's wait before it asks the line again. */
  minHoldMs: 2_000,
  maxHoldMs: 5 * 60_000,
  /**
   * A turn whose refusal slowed its line does not slow it again for this
   * long, doubling with each further slow of the same wait up to
   * `turnSlowCooldownMaxMs`, and meanwhile backs off on its own: it waits at
   * least a pause, and at least as long as since it slowed the line (up to
   * the longest hold), so its tries thin out geometrically. Boxes that cannot
   * be placed while others can (their disk grew, their team's reach) so slow
   * the line ever more rarely and never keep it at its floor for long, and a
   * few turns waiting on a full fleet never retry faster than every hold.
   */
  turnSlowsOnceMs: 15 * 60_000,
  turnSlowCooldownMaxMs: 2 * 60 * 60_000,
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
  /** Present for a large sandbox, which waits in its own line. */
  size?: "large";
  ticket: number;
  /** The turn's execution generation when it parked: the next claim moves past it. */
  executionGeneration: number;
  /** When (epoch ms, database clock) this wait's refusal last slowed the line. */
  slowedAt?: number;
  /** How many times this wait's refusals slowed the line. */
  slows?: number;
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

/** The line of turns waiting for room in `backend`'s sandbox fleet, by size. */
export function sandboxCapacityLine(backend: string, size?: "large"): string {
  return size === "large" ? `sandbox:${backend}:large` : `sandbox:${backend}`;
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

function validInstant(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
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
    (wait.size !== undefined && wait.size !== "large") ||
    !validTicket(wait.ticket) ||
    !validGeneration(wait.executionGeneration)
  ) {
    return null;
  }
  return {
    version: 1,
    backend: wait.backend,
    ...(wait.size === "large" ? { size: "large" as const } : {}),
    ticket: wait.ticket,
    executionGeneration: wait.executionGeneration,
    // Only a well-formed instant counts; anything else reads as never slowed.
    ...(validInstant(wait.slowedAt) ? { slowedAt: wait.slowedAt } : {}),
    ...(validInstant(wait.slowedAt) && validTicket(wait.slows) ? { slows: wait.slows } : {}),
  };
}

/** How long a wait that slowed its line `slows` times does not slow it again. */
export function capacityReleaseTurnCooldownMs(slows: number | undefined): number {
  const doublings = Math.min(16, Math.max(0, (validTicket(slows) ? slows : 1) - 1));
  return Math.min(
    CAPACITY_RELEASE_LINE.turnSlowCooldownMaxMs,
    CAPACITY_RELEASE_LINE.turnSlowsOnceMs * 2 ** doublings,
  );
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

/** Probe windows until a pace starting at `baseRate` reaches the ceiling. */
function windowsToCeiling(baseRate: number): number {
  return Math.max(0, Math.ceil(Math.log2(CAPACITY_RELEASE_LINE.maxRate / baseRate) - 1e-9));
}

/** Tickets admitted by the end of the first `windows` probe windows. */
function admittedByWindow(windows: number, baseRate: number): number {
  return baseRate * PROBE_SECONDS * (2 ** windows - 1);
}

/** Tickets admitted `seconds` after the line started moving at `baseRate`. */
function admittedWithin(seconds: number, baseRate: number): number {
  if (!(seconds > 0)) return 0;
  const ceiling = windowsToCeiling(baseRate);
  const window = Math.floor(seconds / PROBE_SECONDS);
  if (window >= ceiling) {
    return (
      admittedByWindow(ceiling, baseRate) +
      CAPACITY_RELEASE_LINE.maxRate * (seconds - ceiling * PROBE_SECONDS)
    );
  }
  return (
    admittedByWindow(window, baseRate) + baseRate * 2 ** window * (seconds - window * PROBE_SECONDS)
  );
}

/** Seconds after the line started moving until `count` tickets are admitted. */
function secondsToAdmit(count: number, baseRate: number): number {
  if (!(count > 0)) return 0;
  const ceiling = windowsToCeiling(baseRate);
  const byCeiling = admittedByWindow(ceiling, baseRate);
  if (count >= byCeiling) {
    return ceiling * PROBE_SECONDS + (count - byCeiling) / CAPACITY_RELEASE_LINE.maxRate;
  }
  let window = 0;
  while (window + 1 < ceiling && admittedByWindow(window + 1, baseRate) <= count) window += 1;
  return (
    window * PROBE_SECONDS + (count - admittedByWindow(window, baseRate)) / (baseRate * 2 ** window)
  );
}

/** The last ticket the line admitted by `nowMs`. */
export function capacityReleaseAdmittedThrough(state: CapacityReleasePace, nowMs: number): number {
  const seconds = (nowMs - state.advanceFromMs) / 1000;
  return state.admittedThrough + Math.floor(admittedWithin(seconds, state.baseRate) + 1e-9);
}

/** The line's pace at `nowMs`, tickets per second. */
export function capacityReleaseRate(state: CapacityReleasePace, nowMs: number): number {
  const window = Math.max(0, Math.floor((nowMs - state.advanceFromMs) / 1000 / PROBE_SECONDS));
  return Math.min(CAPACITY_RELEASE_LINE.maxRate, state.baseRate * 2 ** Math.min(window, 64));
}

/** When the line admits `ticket` (epoch ms), unless a refusal pauses it first. */
export function capacityReleaseAdmitsAtMs(state: CapacityReleasePace, ticket: number): number {
  const ahead = ticket - state.admittedThrough;
  if (ahead <= 0) return state.advanceFromMs;
  return state.advanceFromMs + Math.ceil(secondsToAdmit(ahead, state.baseRate) * 1000);
}

/**
 * How long one slot takes at the initial pace: a restarted line starts this
 * long ago, so its first ticket is admitted at once and counts as the new
 * pace's (its refusal slows the line).
 */
const RESTART_SLOT_MS = Math.ceil(1000 / CAPACITY_RELEASE_LINE.initialRate);

/**
 * The line once `ticket` restarted it at `nowMs`: `ticket` just admitted at
 * the initial pace, tickets handed out after it waiting their turn. The issue
 * statement writes exactly this.
 */
export function capacityReleaseRestarted(ticket: number, nowMs: number): CapacityReleasePace {
  return {
    admittedThrough: ticket - 1,
    advanceFromMs: nowMs - RESTART_SLOT_MS,
    baseRate: CAPACITY_RELEASE_LINE.initialRate,
  };
}

/**
 * Whether the next ticket handed out on a line as read (null: no row)
 * restarts it: the line has room to spare beyond every ticket handed out, so
 * it has been idle, and the credit it built up must not let a burst through.
 * A line that is moving (at most the next ticket's own slot free) or has
 * tickets waiting keeps going, and the ticket waits its turn.
 */
export function capacityReleaseIssueRestarts(
  state: CapacityReleaseLineState | null,
  nowMs: number,
): boolean {
  return !state || capacityReleaseAdmittedThrough(state, nowMs) > state.issuedThrough;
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

/**
 * The pace after a refusal that counts but must not slow the line (the
 * refused turn is within its slow cooldown): the line pauses, keeping tickets
 * up to `through` waiting, and keeps its pace. Null when the line already
 * stands still from an earlier refusal.
 */
export function capacityReleasePaused(
  state: CapacityReleaseLineState,
  through: number,
  nowMs: number,
): CapacityReleasePace | null {
  if (state.advanceFromMs >= nowMs + CAPACITY_RELEASE_LINE.pauseMs / 2) return null;
  const admitted = capacityReleaseAdmittedThrough(state, nowMs);
  return {
    admittedThrough: Math.max(0, Math.min(admitted, through)),
    advanceFromMs: nowMs + CAPACITY_RELEASE_LINE.pauseMs,
    baseRate: capacityReleaseRate(state, nowMs),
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
 * Hand out the next ticket in one statement, returning the line as it stands
 * with that ticket issued. With `restartFrom`, the line as this worker read
 * it, an idle line restarts in the same statement (`capacityReleaseRestarted`
 * for the new ticket), but only while its revision is still the one read: of
 * a wave of tickets taken together, the first restarts it and the rest wait.
 * A line with no row starts as just restarted.
 */
async function issueTicket(
  db: Pick<Database, "execute">,
  line: string,
  restartFrom?: LineRead,
): Promise<{ ticket: number; read: LineRead & { state: CapacityReleaseLineState } }> {
  // A revision no row has: the statement then restarts nothing.
  const restartRevision =
    restartFrom && capacityReleaseIssueRestarts(restartFrom.state, restartFrom.nowMs)
      ? restartFrom.revision
      : -1;
  const restart = sql`l.revision = ${restartRevision}`;
  const restartedFrom = sql`clock_timestamp() - ${RESTART_SLOT_MS} * interval '1 millisecond'`;
  const [row] = await rawRows<LineRow>(
    db,
    sql`insert into capacity_release_lines as l
        (line, issued_through, admitted_through, advance_from, base_rate, revision, updated_at)
      values (${line}, 1, 0, ${restartedFrom}, ${CAPACITY_RELEASE_LINE.initialRate}, 1,
        clock_timestamp())
      on conflict (line) do update set
        issued_through = l.issued_through + 1,
        admitted_through = case when ${restart} then l.issued_through else l.admitted_through end,
        advance_from = case when ${restart} then ${restartedFrom} else l.advance_from end,
        base_rate = case when ${restart} then ${CAPACITY_RELEASE_LINE.initialRate}
          else l.base_rate end,
        revision = case when ${restart} then l.revision + 1 else l.revision end,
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
 * Hand out the next ticket and set the line to `pace` in one statement, while
 * its pace is still the one `seen` read (a line with no row starts at
 * `pace`). Null when the pace changed since then, with no ticket handed out:
 * the caller takes its ticket the ordinary way and decides again.
 */
async function issueTicketAtPace(
  db: Pick<Database, "execute">,
  line: string,
  seen: LineRead,
  pace: CapacityReleasePace,
): Promise<{ ticket: number; read: LineRead & { state: CapacityReleaseLineState } } | null> {
  const admittedThrough = Math.max(0, Math.floor(pace.admittedThrough));
  const advanceFrom = sql`to_timestamp(${pace.advanceFromMs}::double precision / 1000)`;
  const [row] = await rawRows<LineRow>(
    db,
    seen.state
      ? sql`update capacity_release_lines as l
          set issued_through = l.issued_through + 1,
              admitted_through = ${admittedThrough},
              advance_from = ${advanceFrom},
              base_rate = ${pace.baseRate},
              revision = l.revision + 1,
              updated_at = clock_timestamp()
          where l.line = ${line} and l.revision = ${seen.revision}
          returning ${CAPACITY_RELEASE_LINE_READ_COLUMNS}`
      : sql`insert into capacity_release_lines as l
          (line, issued_through, admitted_through, advance_from, base_rate, revision, updated_at)
        values (${line}, 1, ${admittedThrough}, ${advanceFrom}, ${pace.baseRate}, 1,
          clock_timestamp())
        on conflict (line) do nothing
        returning ${CAPACITY_RELEASE_LINE_READ_COLUMNS}`,
  );
  if (!row) return null;
  const read = capacityReleaseLineRead(row);
  if (!read.state) throw new Error("Capacity release line could not be read");
  return {
    ticket: read.state.issuedThrough,
    read: read as LineRead & { state: CapacityReleaseLineState },
  };
}

/**
 * Apply a change of pace computed from `read`, in one compare-and-set
 * statement; on a concurrent change, read again and let `decide` look at the
 * line as it now stands. Returns the pace the line ends with, and whether
 * the change settled (false when every try lost to another change) and was
 * written by this call.
 */
async function changePace(
  db: Pick<Database, "execute">,
  line: string,
  read: LineRead,
  decide: (read: LineRead & { state: CapacityReleaseLineState }) => CapacityReleasePace | null,
): Promise<{
  pace: CapacityReleasePace | null;
  nowMs: number;
  settled: boolean;
  changed: boolean;
}> {
  let current = read;
  for (let attempt = 0; attempt < CAPACITY_RELEASE_LINE.writeAttempts; attempt += 1) {
    if (!current.state) return { pace: null, nowMs: current.nowMs, settled: true, changed: false };
    const next = decide(current as LineRead & { state: CapacityReleaseLineState });
    if (!next) return { pace: current.state, nowMs: current.nowMs, settled: true, changed: false };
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
    if (written) return { pace: next, nowMs: current.nowMs, settled: true, changed: true };
    current = await readLine(db, line);
  }
  return { pace: current.state, nowMs: current.nowMs, settled: false, changed: false };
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
  // A ticket newer than any the line handed out is left from before its row
  // was lost: it is not waiting behind anyone.
  if (
    !state ||
    ticket > state.issuedThrough ||
    ticket <= capacityReleaseAdmittedThrough(state, nowMs)
  ) {
    return { admitted: true, admitAtMs: nowMs, nowMs };
  }
  return { admitted: false, admitAtMs: capacityReleaseAdmitsAtMs(state, ticket), nowMs };
}

/**
 * A ticket for a turn that found capacity and joins `line` to be released:
 * admitted now when the line was idle (it restarts) or has reached it,
 * otherwise when it will be. A read and one issue statement, each committing
 * on its own, so the line row is never held.
 */
export async function takeCapacityReleaseTicket(
  db: Pick<Database, "execute">,
  input: { line: string },
): Promise<{ ticket: number; admitted: boolean; admitAtMs: number; nowMs: number }> {
  if (!validCapacityReleaseLine(input.line)) throw new Error("Invalid capacity release line");
  const seen = await readLine(db, input.line);
  const { ticket, read } = await issueTicket(db, input.line, seen);
  return { ticket, ...capacityReleaseAdmission(read, ticket) };
}

/**
 * Record that a turn found no room (a full sandbox fleet), and give it its
 * place. A turn still holding a ticket the line has not reached keeps it. Any
 * other turn takes a new ticket at the back. The line pauses and slows when
 * the refusal is news: the current pace admitted the refused ticket
 * (`capacityReleaseRefusalCounts`), or the line had nothing waiting, so the
 * fleet filled while it was idle. A refusal of a brand-new turn behind a
 * moving line changes nothing, and neither does one by a turn whose refusal
 * slowed the line within its cooldown (`slowedAtMs` and `slows`, from its
 * place in line; `capacityReleaseTurnCooldownMs`): that turn only rejoins at
 * the back (restarting an idle line, so its
 * ticket is never let through on credit) and backs off on its own, holding
 * at least a pause and at least as long as since it slowed the line. When the
 * current pace of a moving line admitted that turn, its refusal still pauses
 * the line, keeping its pace, so a fleet that stays full holds the others
 * back too.
 * A refusal that slows the line takes its ticket in the same statement as the
 * slow, when the line's pace has not changed since this turn looked. Taken
 * apart, the line would for a moment admit the refused ticket (at once on a
 * new line, on credit on an idle one), and a refusal beside it would see a
 * line moving with room ahead and come back before the pause ends.
 * Returns the ticket, how long the turn holds before it asks the line again,
 * and when and how often its refusals slowed the line (now and once more,
 * when this one did).
 */
export async function recordCapacityReleaseRefusal(
  db: Pick<Database, "execute">,
  input: {
    line: string;
    ticket?: number | undefined;
    slowedAtMs?: number | undefined;
    slows?: number | undefined;
  },
): Promise<{ ticket: number; holdMs: number; slowedAtMs?: number; slows?: number }> {
  if (!validCapacityReleaseLine(input.line)) throw new Error("Invalid capacity release line");
  const held = validTicket(input.ticket) ? input.ticket : undefined;
  const slowedAtMs = validInstant(input.slowedAtMs) ? input.slowedAtMs : undefined;
  const slows = slowedAtMs === undefined ? 0 : validTicket(input.slows) ? input.slows : 1;
  const slowed = slowedAtMs !== undefined ? { slowedAtMs, slows } : {};
  const seen = await readLine(db, input.line);
  if (held !== undefined && seen.state) {
    const admission = capacityReleaseAdmission(seen, held);
    if (!admission.admitted) {
      return {
        ticket: held,
        holdMs: capacityReleaseHoldMs(admission.admitAtMs, seen.nowMs),
        ...slowed,
      };
    }
  }
  if (slowedAtMs !== undefined && seen.nowMs - slowedAtMs < capacityReleaseTurnCooldownMs(slows)) {
    const pauses =
      held !== undefined &&
      seen.state !== null &&
      !capacityReleaseIdle(seen.state, seen.nowMs) &&
      capacityReleaseRefusalCounts(seen.state, held, seen.nowMs);
    const { ticket, read } = await issueTicket(db, input.line, seen);
    let { admitAtMs, nowMs } = capacityReleaseAdmission(read, ticket);
    if (pauses && seen.state) {
      const through = Math.min(ticket - 1, seen.state.issuedThrough);
      const paused = await changePace(db, input.line, read, (current) =>
        held !== undefined && capacityReleaseRefusalCounts(current.state, held, current.nowMs)
          ? capacityReleasePaused(current.state, through, current.nowMs)
          : null,
      );
      if (paused.changed && paused.pace) {
        admitAtMs = capacityReleaseAdmitsAtMs(paused.pace, ticket);
        nowMs = paused.nowMs;
      }
    }
    const backoffMs = Math.max(CAPACITY_RELEASE_LINE.pauseMs, nowMs - slowedAtMs);
    return {
      ticket,
      holdMs: capacityReleaseHoldMs(Math.max(admitAtMs, nowMs + backoffMs), nowMs),
      ...slowed,
    };
  }
  const counts =
    !seen.state ||
    capacityReleaseIdle(seen.state, seen.nowMs) ||
    (held !== undefined && capacityReleaseRefusalCounts(seen.state, held, seen.nowMs));
  // The ticket and the slow in one statement: the line slowed as this turn
  // saw it (a line with no row, as its first ticket would start it), keeping
  // every ticket handed out before this one waiting.
  const slowedPace = counts
    ? capacityReleaseSlowed(
        seen.state ?? { issuedThrough: 1, ...capacityReleaseRestarted(1, seen.nowMs) },
        seen.state?.issuedThrough ?? 0,
        seen.nowMs,
      )
    : null;
  const slowedTicket = slowedPace
    ? await issueTicketAtPace(db, input.line, seen, slowedPace)
    : null;
  if (slowedPace && slowedTicket) {
    const { ticket, read } = slowedTicket;
    return {
      ticket,
      holdMs: capacityReleaseHoldMs(capacityReleaseAdmitsAtMs(slowedPace, ticket), read.nowMs),
      slowedAtMs: Math.floor(read.nowMs),
      slows: slows + 1,
    };
  }
  // The line already stands still, or its pace changed since this turn
  // looked: hand out the ticket, then decide on the line as it now stands.
  const { ticket, read } = await issueTicket(db, input.line);
  // The refused turn's new ticket waits: the line slows when the refusal
  // counts, and never lets it straight through on credit. Tickets handed out
  // since this turn looked (refused alongside it) wait with it.
  const through = Math.min(ticket - 1, seen.state?.issuedThrough ?? 0);
  const { pace, nowMs, settled, changed } = await changePace(db, input.line, read, (current) =>
    counts || ticket <= capacityReleaseAdmittedThrough(current.state, current.nowMs)
      ? capacityReleaseSlowed(current.state, through, current.nowMs)
      : null,
  );
  // A change that never settled (the line kept changing under it) holds the
  // turn for a pause rather than letting it straight back to a full fleet.
  const admitAtMs = !settled
    ? nowMs + CAPACITY_RELEASE_LINE.pauseMs
    : pace
      ? capacityReleaseAdmitsAtMs(pace, ticket)
      : nowMs;
  return {
    ticket,
    holdMs: capacityReleaseHoldMs(admitAtMs, nowMs),
    ...(changed ? { slowedAtMs: Math.floor(nowMs), slows: slows + 1 } : slowed),
  };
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
