import { describe, expect, test } from "bun:test";
import { DatabaseClock } from "../src/sessions/database-clock";

/** A database whose clock is `offsetMs` ahead of a monotonic clock the test moves. */
function clockAt(offsetMs: number) {
  let monotonic = 1_000;
  const clock = new DatabaseClock(() => monotonic);
  return {
    clock,
    /** How far this process's idea of the database clock is from the truth. */
    errorMs: () => clock.now() - (monotonic + offsetMs),
    /** One statement: `before` ms until it reads now(), `after` ms until its answer is here. */
    statement: (before: number, after: number) => {
      const requestedAtMs = monotonic;
      monotonic += before;
      const nowMs = monotonic + offsetMs;
      monotonic += after;
      clock.observe(nowMs, requestedAtMs);
    },
    shift: (ms: number) => {
      offsetMs += ms;
    },
  };
}

describe("the database clock", () => {
  test("a slow answer keeps what a fast one proved", () => {
    const db = clockAt(5_000_000);
    db.statement(1, 2);
    expect(db.errorMs()).toBe(-2);
    db.statement(1, 400);
    expect(db.errorMs()).toBe(-2);
    // Sent late instead of answered late: just as little proof.
    db.statement(400, 2);
    expect(db.errorMs()).toBe(-2);
  });

  test("faster answers correct a first slow one, and it never runs ahead", () => {
    const db = clockAt(-120_000);
    db.statement(1, 400);
    expect(db.errorMs()).toBe(-400);
    for (const after of [30, 3, 50, 1]) {
      db.statement(2, after);
      expect(db.errorMs()).toBeLessThanOrEqual(0);
    }
    expect(db.errorMs()).toBe(-1);
  });

  test("follows a database clock that moves either way", () => {
    const db = clockAt(0);
    db.statement(1, 1);
    db.shift(-10_000);
    db.statement(1, 1);
    expect(Math.abs(db.errorMs())).toBeLessThanOrEqual(1);
    db.shift(20_000);
    db.statement(1, 1);
    expect(Math.abs(db.errorMs())).toBeLessThanOrEqual(1);
  });

  test("is this process's clock until the database answered, and ignores a missing now()", () => {
    const clock = new DatabaseClock();
    clock.observe(Number.NaN, performance.now());
    expect(Math.abs(clock.now() - Date.now())).toBeLessThan(1_000);
  });
});
