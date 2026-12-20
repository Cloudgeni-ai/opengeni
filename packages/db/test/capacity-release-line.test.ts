import { describe, expect, test } from "bun:test";
import {
  CAPACITY_RELEASE_LINE,
  capacityReleaseAdmitsAtMs,
  capacityReleaseAdmittedThrough,
  capacityReleaseAfterIssue,
  capacityReleaseAfterRefusal,
  capacityReleaseHoldMs,
  capacityReleaseRate,
  sandboxCapacityWaitFromMetadata,
  subscriptionCapacityLine,
  subscriptionCapacityReleaseFromMetadata,
  validCapacityReleaseLine,
  type CapacityReleaseLineState,
} from "../src/capacity-release-line";

const T0 = Date.parse("2026-12-19T22:05:00Z");
const { pauseMs, minRate, initialRate, maxRate } = CAPACITY_RELEASE_LINE;

describe("a capacity release line", () => {
  test("the first refusal pauses the line just before the refused ticket", () => {
    const state = capacityReleaseAfterRefusal(null, 100, T0)!;
    expect(state).toEqual({
      admittedThrough: 99,
      advanceFromMs: T0 + pauseMs,
      baseRate: initialRate,
    });
    expect(capacityReleaseAdmittedThrough(state, T0 + pauseMs - 1)).toBe(99);
    // It goes first once the line moves.
    const first = capacityReleaseAdmitsAtMs(state, 100);
    expect(first).toBeGreaterThan(T0 + pauseMs);
    expect(capacityReleaseAdmittedThrough(state, first)).toBeGreaterThanOrEqual(100);
    expect(capacityReleaseAdmittedThrough(state, first - 5)).toBe(99);
  });

  test("a burst of refusals while the line stands still writes it once", () => {
    const state = capacityReleaseAfterRefusal(null, 1, T0)!;
    for (let ticket = 2; ticket < 500; ticket += 1) {
      expect(capacityReleaseAfterRefusal(state, ticket, T0 + 1_000)).toBeNull();
    }
  });

  test("the line admits in order, ramping up and never faster than its ceiling", () => {
    const state: CapacityReleaseLineState = {
      admittedThrough: 0,
      advanceFromMs: T0,
      baseRate: minRate,
    };
    let previous = T0;
    for (let ticket = 1; ticket <= 2_000; ticket += 1) {
      const at = capacityReleaseAdmitsAtMs(state, ticket);
      expect(at).toBeGreaterThanOrEqual(previous);
      expect(capacityReleaseAdmittedThrough(state, at)).toBeGreaterThanOrEqual(ticket);
      previous = at;
    }
    // The 475 turns of the staging burst return over minutes, not at once.
    const burst = (capacityReleaseAdmitsAtMs(state, 475) - T0) / 1000;
    expect(burst).toBeGreaterThan(60);
    expect(burst).toBeLessThan(10 * 60);
    // In any ten seconds, at most the ceiling's worth.
    for (let second = 0; second < 600; second += 7) {
      const from = capacityReleaseAdmittedThrough(state, T0 + second * 1000);
      const to = capacityReleaseAdmittedThrough(state, T0 + (second + 10) * 1000);
      expect(to - from).toBeLessThanOrEqual(maxRate * 10 + 1);
    }
    expect(capacityReleaseRate(state, T0 + 3_600_000)).toBe(maxRate);
  });

  test("an admitted turn refused again goes back to the front, and the pace halves", () => {
    const moving: CapacityReleaseLineState = {
      admittedThrough: 10,
      advanceFromMs: T0,
      baseRate: 2,
    };
    const now = T0 + 20_000;
    const admitted = capacityReleaseAdmittedThrough(moving, now);
    expect(admitted).toBeGreaterThan(40);
    const next = capacityReleaseAfterRefusal(moving, 30, now)!;
    expect(next.admittedThrough).toBe(29);
    expect(next.advanceFromMs).toBe(now + pauseMs);
    expect(next.baseRate).toBeCloseTo(capacityReleaseRate(moving, now) / 2);
    // A ticket the line had not reached keeps everything admitted so far.
    const fresh = capacityReleaseAfterRefusal(moving, 1_000, now)!;
    expect(fresh.admittedThrough).toBe(admitted);
    // Repeated refusals of admitted turns never stop the line.
    let state: CapacityReleaseLineState = moving;
    for (let ticket = 40; ticket > 20; ticket -= 1) {
      state = capacityReleaseAfterRefusal(state, ticket, now)!;
      expect(state.admittedThrough).toBe(ticket - 1);
    }
    expect(state.baseRate).toBe(minRate);
    expect(Number.isFinite(capacityReleaseAdmitsAtMs(state, 1_000_000))).toBe(true);
    // A turn admitted before the line moved back, refused while it stands
    // still, waits just behind the front without pausing it again.
    expect(capacityReleaseAfterRefusal(state, 30, now + 1_000)).toBeNull();
  });

  test("a line idle for a long time restarts just before a new refusal", () => {
    const idle: CapacityReleaseLineState = {
      admittedThrough: 5,
      advanceFromMs: T0 - 24 * 3_600_000,
      baseRate: 1,
    };
    const next = capacityReleaseAfterRefusal(idle, 9_000, T0)!;
    expect(next.admittedThrough).toBe(8_999);
    expect(next.baseRate).toBe(maxRate / 2);
  });

  test("holds stay within their bounds", () => {
    expect(capacityReleaseHoldMs(T0 - 10_000, T0)).toBe(CAPACITY_RELEASE_LINE.minHoldMs);
    expect(capacityReleaseHoldMs(T0 + 3_600_000, T0)).toBe(CAPACITY_RELEASE_LINE.maxHoldMs);
    expect(capacityReleaseHoldMs(T0 + 30_000, T0)).toBe(30_000);
    expect(capacityReleaseHoldMs(Number.NaN, T0)).toBe(CAPACITY_RELEASE_LINE.minHoldMs);
  });

  test("only a well-formed place in line is read from a turn", () => {
    const valid = { version: 1 as const, backend: "compute", ticket: 7, executionGeneration: 3 };
    expect(sandboxCapacityWaitFromMetadata({ sandboxCapacityWaitV1: valid })).toEqual(valid);
    for (const bad of [
      { ...valid, version: 2 },
      { ...valid, backend: "Compute!" },
      { ...valid, ticket: 0 },
      { ...valid, ticket: 1.5 },
      { ...valid, executionGeneration: -1 },
      "compute",
      [valid],
    ]) {
      expect(sandboxCapacityWaitFromMetadata({ sandboxCapacityWaitV1: bad })).toBeNull();
    }
    expect(sandboxCapacityWaitFromMetadata(null)).toBeNull();
  });

  test("an idle line admits a lone ticket at once; a burst after it ramps up from the start", () => {
    // Nothing waiting: a new ticket goes straight through.
    const fresh = capacityReleaseAfterIssue(null, 1, T0)!;
    expect(capacityReleaseAdmittedThrough(fresh, T0)).toBe(1);
    const longIdle: CapacityReleaseLineState = {
      admittedThrough: 3,
      advanceFromMs: T0 - 3_600_000,
      baseRate: maxRate,
    };
    const restarted = capacityReleaseAfterIssue(longIdle, 4, T0)!;
    expect(restarted).toEqual({ admittedThrough: 4, advanceFromMs: T0, baseRate: initialRate });
    // The rest of a burst of 474 waits its turn: none of it before its
    // place, and all of it over a couple of minutes, not in a few seconds.
    let line = restarted;
    for (let ticket = 5; ticket <= 477; ticket += 1) {
      expect(capacityReleaseAfterIssue(line, ticket, T0 + 50)).toBeNull();
    }
    expect(capacityReleaseAdmittedThrough(line, T0 + 10_000)).toBeLessThan(20);
    const drained = (capacityReleaseAdmitsAtMs(line, 477) - T0) / 1000;
    expect(drained).toBeGreaterThan(60);
    expect(drained).toBeLessThan(5 * 60);
    // Once it has admitted everything, the next ticket restarts it again.
    line = capacityReleaseAfterIssue(line, 478, T0 + 3_600_000)!;
    expect(line.admittedThrough).toBe(478);
  });

  test("a subscription line is one per pool, and only a well-formed ticket is read", () => {
    const account = "049D0B24-7665-4DBE-A7D8-4C2DC8E5674C";
    const line = subscriptionCapacityLine("codex", account);
    expect(line).toBe("subscription:codex:049d0b24-7665-4dbe-a7d8-4c2dc8e5674c");
    expect(validCapacityReleaseLine(line)).toBe(true);
    expect(validCapacityReleaseLine("sandbox:compute")).toBe(true);
    for (const bad of ["", "sandbox", "Sandbox:compute", "sandbox:", `x:${"a".repeat(200)}`, 7]) {
      expect(validCapacityReleaseLine(bad)).toBe(false);
    }
    const valid = { version: 1 as const, line, ticket: 12, executionGeneration: 4 };
    expect(
      subscriptionCapacityReleaseFromMetadata({ subscriptionCapacityReleaseV1: valid }),
    ).toEqual(valid);
    for (const bad of [
      { ...valid, version: 2 },
      { ...valid, line: "nope" },
      { ...valid, ticket: -1 },
      { ...valid, executionGeneration: 1.5 },
      null,
    ]) {
      expect(
        subscriptionCapacityReleaseFromMetadata({ subscriptionCapacityReleaseV1: bad }),
      ).toBeNull();
    }
  });
});
