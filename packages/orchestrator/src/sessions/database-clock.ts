/**
 * The database's clock as this process knows it, on top of the monotonic
 * clock (a wall clock step here does not move it).
 *
 * A statement's now() is read at some moment between sending the statement
 * and getting its answer, and the answer can take long: a commit that waits
 * for the disk holds it back for hundreds of milliseconds. So an answer only
 * bounds the offset. It is moved no further than those bounds require: a
 * slow answer, whose bounds are wide, keeps what faster answers proved.
 *
 * Before the first answer it is this process's own clock. The first answer
 * sets the earliest time it allows, and later ones only raise that while it
 * is too low, so this clock runs a few milliseconds behind the database's
 * rather than ahead: a timer set on it does not fire before the row is due.
 */
export class DatabaseClock {
  private offsetMs: number | null = null;

  constructor(private readonly monotonicMs: () => number = () => performance.now()) {}

  /** An answer that just arrived, to a statement sent at `requestedAtMs` (monotonic). */
  observe(nowMs: number, requestedAtMs: number): void {
    if (!Number.isFinite(nowMs)) return;
    const lowest = nowMs - this.monotonicMs();
    const highest = nowMs - requestedAtMs;
    this.offsetMs =
      this.offsetMs === null ? lowest : Math.min(highest, Math.max(lowest, this.offsetMs));
  }

  /** Now on the database's clock (epoch ms). */
  now(): number {
    return this.offsetMs === null ? Date.now() : this.monotonicMs() + this.offsetMs;
  }
}
