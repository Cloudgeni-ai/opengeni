import { describe, expect, test } from "bun:test";
import {
  SANDBOX_CAPACITY_GATE,
  sandboxCapacityAdmitsAtMs,
  sandboxCapacityAdmittedThrough,
  sandboxCapacityGateAfterRefusal,
  sandboxCapacityHoldMs,
  sandboxCapacityRate,
  sandboxCapacityWaitFromMetadata,
  type SandboxCapacityGateState,
} from "../src/sandbox-capacity-gate";

const T0 = Date.parse("2026-12-19T22:05:00Z");
const { pauseMs, minRate, initialRate, maxRate } = SANDBOX_CAPACITY_GATE;

describe("the sandbox capacity line", () => {
  test("the first refusal pauses the line just before the refused ticket", () => {
    const state = sandboxCapacityGateAfterRefusal(null, 100, T0)!;
    expect(state).toEqual({
      admittedThrough: 99,
      advanceFromMs: T0 + pauseMs,
      baseRate: initialRate,
    });
    expect(sandboxCapacityAdmittedThrough(state, T0 + pauseMs - 1)).toBe(99);
    // It goes first once the line moves.
    const first = sandboxCapacityAdmitsAtMs(state, 100);
    expect(first).toBeGreaterThan(T0 + pauseMs);
    expect(sandboxCapacityAdmittedThrough(state, first)).toBeGreaterThanOrEqual(100);
    expect(sandboxCapacityAdmittedThrough(state, first - 5)).toBe(99);
  });

  test("a burst of refusals while the line stands still writes it once", () => {
    const state = sandboxCapacityGateAfterRefusal(null, 1, T0)!;
    for (let ticket = 2; ticket < 500; ticket += 1) {
      expect(sandboxCapacityGateAfterRefusal(state, ticket, T0 + 1_000)).toBeNull();
    }
  });

  test("the line admits in order, ramping up and never faster than its ceiling", () => {
    const state: SandboxCapacityGateState = {
      admittedThrough: 0,
      advanceFromMs: T0,
      baseRate: minRate,
    };
    let previous = T0;
    for (let ticket = 1; ticket <= 2_000; ticket += 1) {
      const at = sandboxCapacityAdmitsAtMs(state, ticket);
      expect(at).toBeGreaterThanOrEqual(previous);
      expect(sandboxCapacityAdmittedThrough(state, at)).toBeGreaterThanOrEqual(ticket);
      previous = at;
    }
    // The 475 turns of the staging burst return over minutes, not at once.
    const burst = (sandboxCapacityAdmitsAtMs(state, 475) - T0) / 1000;
    expect(burst).toBeGreaterThan(60);
    expect(burst).toBeLessThan(10 * 60);
    // In any ten seconds, at most the ceiling's worth.
    for (let second = 0; second < 600; second += 7) {
      const from = sandboxCapacityAdmittedThrough(state, T0 + second * 1000);
      const to = sandboxCapacityAdmittedThrough(state, T0 + (second + 10) * 1000);
      expect(to - from).toBeLessThanOrEqual(maxRate * 10 + 1);
    }
    expect(sandboxCapacityRate(state, T0 + 3_600_000)).toBe(maxRate);
  });

  test("an admitted turn refused again goes back to the front, and the pace halves", () => {
    const moving: SandboxCapacityGateState = {
      admittedThrough: 10,
      advanceFromMs: T0,
      baseRate: 2,
    };
    const now = T0 + 20_000;
    const admitted = sandboxCapacityAdmittedThrough(moving, now);
    expect(admitted).toBeGreaterThan(40);
    const next = sandboxCapacityGateAfterRefusal(moving, 30, now)!;
    expect(next.admittedThrough).toBe(29);
    expect(next.advanceFromMs).toBe(now + pauseMs);
    expect(next.baseRate).toBeCloseTo(sandboxCapacityRate(moving, now) / 2);
    // A ticket the line had not reached keeps everything admitted so far.
    const fresh = sandboxCapacityGateAfterRefusal(moving, 1_000, now)!;
    expect(fresh.admittedThrough).toBe(admitted);
    // Repeated refusals of admitted turns never stop the line.
    let state: SandboxCapacityGateState = moving;
    for (let ticket = 40; ticket > 20; ticket -= 1) {
      state = sandboxCapacityGateAfterRefusal(state, ticket, now)!;
      expect(state.admittedThrough).toBe(ticket - 1);
    }
    expect(state.baseRate).toBe(minRate);
    expect(Number.isFinite(sandboxCapacityAdmitsAtMs(state, 1_000_000))).toBe(true);
    // A turn admitted before the line moved back, refused while it stands
    // still, waits just behind the front without pausing it again.
    expect(sandboxCapacityGateAfterRefusal(state, 30, now + 1_000)).toBeNull();
  });

  test("a line idle for a long time restarts just before a new refusal", () => {
    const idle: SandboxCapacityGateState = {
      admittedThrough: 5,
      advanceFromMs: T0 - 24 * 3_600_000,
      baseRate: 1,
    };
    const next = sandboxCapacityGateAfterRefusal(idle, 9_000, T0)!;
    expect(next.admittedThrough).toBe(8_999);
    expect(next.baseRate).toBe(maxRate / 2);
  });

  test("holds stay within their bounds", () => {
    expect(sandboxCapacityHoldMs(T0 - 10_000, T0)).toBe(SANDBOX_CAPACITY_GATE.minHoldMs);
    expect(sandboxCapacityHoldMs(T0 + 3_600_000, T0)).toBe(SANDBOX_CAPACITY_GATE.maxHoldMs);
    expect(sandboxCapacityHoldMs(T0 + 30_000, T0)).toBe(30_000);
    expect(sandboxCapacityHoldMs(Number.NaN, T0)).toBe(SANDBOX_CAPACITY_GATE.minHoldMs);
  });

  test("only a well-formed place in line is read from a turn", () => {
    const valid = { version: 1, backend: "compute", ticket: 7, executionGeneration: 3 };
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
});
