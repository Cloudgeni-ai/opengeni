import { describe, expect, test } from "bun:test";
import {
  CAPACITY_RELEASE_LINE,
  capacityReleaseAdmitsAtMs,
  capacityReleaseAdmittedThrough,
  capacityReleaseAdmission,
  capacityReleaseHoldMs,
  capacityReleaseIdle,
  capacityReleaseIssueRestarts,
  capacityReleasePaused,
  capacityReleaseRate,
  capacityReleaseRefusalCounts,
  capacityReleaseRestarted,
  capacityReleaseSlowed,
  capacityReleaseTurnCooldownMs,
  sandboxCapacityWaitFromMetadata,
  subscriptionCapacityLine,
  subscriptionCapacityReleaseFromMetadata,
  validCapacityReleaseLine,
  type CapacityReleaseLineState,
} from "../src/capacity-release-line";
import { publicSessionTurn } from "../src/session-turn-mapping";
import type { SessionTurn } from "@opengeni/contracts";

const T0 = Date.parse("2026-12-19T22:05:00Z");
const { pauseMs, probeMs, minRate, initialRate, maxRate } = CAPACITY_RELEASE_LINE;

/** A line idle for a day with `issued` tickets handed out (all admitted). */
function idleLine(issued: number): CapacityReleaseLineState {
  return {
    issuedThrough: issued,
    admittedThrough: issued,
    advanceFromMs: T0 - 24 * 3_600_000,
    baseRate: initialRate,
  };
}

/**
 * Hand out one more ticket the way the issue statement does: an idle line
 * (as `seen` by the taker, when its revision still stands) restarts.
 */
function issue(
  state: CapacityReleaseLineState,
  nowMs: number,
  seen: CapacityReleaseLineState = state,
): CapacityReleaseLineState {
  const ticket = state.issuedThrough + 1;
  const issued = { ...state, issuedThrough: ticket };
  return seen === state && capacityReleaseIssueRestarts(seen, nowMs)
    ? { ...issued, ...capacityReleaseRestarted(ticket, nowMs) }
    : issued;
}

describe("a capacity release line", () => {
  test("an idle line admits a lone ticket at once, and its refusal is news", () => {
    const line = issue(idleLine(5), T0);
    expect(capacityReleaseAdmittedThrough(line, T0)).toBe(6);
    expect(capacityReleaseRefusalCounts(line, 6, T0)).toBe(true);
    // Its refusal pauses the line before the refused turn's new ticket.
    const slowed = capacityReleaseSlowed({ ...line, issuedThrough: 7 }, 6, T0)!;
    expect(slowed).toMatchObject({ admittedThrough: 6, advanceFromMs: T0 + pauseMs });
    expect(capacityReleaseAdmittedThrough(slowed, T0 + pauseMs - 1)).toBe(6);
    expect(capacityReleaseAdmitsAtMs(slowed, 7)).toBeGreaterThan(T0 + pauseMs);
  });

  test("a backlog of 474 is released at the starting pace through the probe window, then ramps", () => {
    let line = issue(idleLine(0), T0);
    for (let i = 0; i < 473; i += 1) line = issue(line, T0 + 50);
    expect(line.issuedThrough).toBe(474);
    // Through the probe window it holds the starting pace: about 75 tickets,
    // not most of the backlog (the Dec 19 release put 474 out in 99 s).
    const byProbeEnd = capacityReleaseAdmittedThrough(line, T0 + probeMs);
    expect(byProbeEnd).toBeLessThanOrEqual(initialRate * (probeMs / 1000) + 2);
    expect(capacityReleaseAdmittedThrough(line, T0 + 99_000)).toBeLessThan(60);
    const drained = (capacityReleaseAdmitsAtMs(line, 474) - T0) / 1000;
    expect(drained).toBeGreaterThan(200);
    expect(drained).toBeLessThan(10 * 60);
    // Admission is in order, and in any ten seconds at most the ceiling's worth.
    let previous = T0 - 3_000;
    for (let ticket = 1; ticket <= 474; ticket += 1) {
      const at = capacityReleaseAdmitsAtMs(line, ticket);
      expect(at).toBeGreaterThanOrEqual(previous);
      expect(capacityReleaseAdmittedThrough(line, at)).toBeGreaterThanOrEqual(ticket);
      previous = at;
    }
    for (let second = 0; second < 3_600; second += 7) {
      const from = capacityReleaseAdmittedThrough(line, T0 + second * 1000);
      const to = capacityReleaseAdmittedThrough(line, T0 + (second + 10) * 1000);
      expect(to - from).toBeLessThanOrEqual(maxRate * 10 + 1);
    }
    // A pace that holds keeps speeding up to the ceiling as capacity grows.
    expect(capacityReleaseRate(line, T0 + probeMs - 3_000)).toBe(initialRate);
    expect(capacityReleaseRate(line, T0 + 3_600_000)).toBe(maxRate);
    // It only doubles once a whole window passed with nothing refused, so a
    // window never releases more than twice what the one before showed the
    // system could take, however slowly refusals come back.
    const start = line.advanceFromMs;
    expect(capacityReleaseRate(line, start + probeMs - 1_000)).toBe(initialRate);
    expect(capacityReleaseRate(line, start + probeMs + 1_000)).toBe(initialRate * 2);
    expect(capacityReleaseRate(line, start + 2 * probeMs - 1_000)).toBe(initialRate * 2);
    let previousWindow = capacityReleaseAdmittedThrough(line, start + probeMs);
    for (let window = 2; window <= 8; window += 1) {
      const released =
        capacityReleaseAdmittedThrough(line, start + window * probeMs) -
        capacityReleaseAdmittedThrough(line, start + (window - 1) * probeMs);
      expect(released).toBeLessThanOrEqual(2 * Math.max(previousWindow, 1) + 1);
      previousWindow = released;
    }
  });

  test("new turns refused behind a moving line never stop it: everyone waiting is released", () => {
    // A full fleet: 200 turns parked, and a brand-new turn refused every second.
    let line: CapacityReleaseLineState = {
      issuedThrough: 200,
      admittedThrough: 0,
      advanceFromMs: T0 + pauseMs,
      baseRate: initialRate,
    };
    for (let second = 1; second <= 30 * 60; second += 1) {
      const now = T0 + second * 1000;
      // A brand-new turn's refusal is news only when nothing was waiting.
      const counts = capacityReleaseIdle(line, now);
      line = { ...line, issuedThrough: line.issuedThrough + 1 };
      if (counts) line = { ...line, ...capacityReleaseSlowed(line, line.issuedThrough - 1, now) };
    }
    expect(capacityReleaseAdmittedThrough(line, T0 + 30 * 60_000)).toBeGreaterThanOrEqual(200);
  });

  test("a burst of refusals slows the line once, and an earlier pace's tickets say nothing new", () => {
    const moving: CapacityReleaseLineState = {
      issuedThrough: 1_000,
      admittedThrough: 10,
      advanceFromMs: T0,
      baseRate: 2,
    };
    const now = T0 + 20_000;
    const admitted = capacityReleaseAdmittedThrough(moving, now);
    expect(admitted).toBe(50);
    // Not reached yet, or admitted before the line last changed: no news.
    expect(capacityReleaseRefusalCounts(moving, 51, now)).toBe(false);
    expect(capacityReleaseRefusalCounts(moving, 10, now)).toBe(false);
    expect(capacityReleaseRefusalCounts(moving, 30, now)).toBe(true);
    const slowed = capacityReleaseSlowed(moving, moving.issuedThrough, now)!;
    expect(slowed).toEqual({ admittedThrough: 50, advanceFromMs: now + pauseMs, baseRate: 1 });
    const after = { ...moving, ...slowed };
    // The rest of the burst, refused while it stands still, changes nothing,
    // and tickets the earlier pace admitted are no longer news at all.
    for (const ticket of [50, 40, 30, 20]) {
      expect(capacityReleaseRefusalCounts(after, ticket, now + 1_000)).toBe(false);
      expect(capacityReleaseSlowed(after, after.issuedThrough, now + 1_000)).toBeNull();
    }
    // Repeated news never stops the line: the pace floors at the minimum.
    let state: CapacityReleaseLineState = after;
    for (let i = 0; i < 20; i += 1) {
      const at = state.advanceFromMs;
      state = { ...state, ...capacityReleaseSlowed(state, state.issuedThrough, at)! };
    }
    expect(state.baseRate).toBe(minRate);
    expect(Number.isFinite(capacityReleaseAdmitsAtMs(state, 1_000_000))).toBe(true);
    // A cooled turn's refusal pauses the moving line but keeps its pace,
    // once per pause.
    const paused = capacityReleasePaused(moving, 40, now)!;
    expect(paused).toEqual({ admittedThrough: 40, advanceFromMs: now + pauseMs, baseRate: 2 });
    expect(capacityReleasePaused({ ...moving, ...paused }, 40, now + 1_000)).toBeNull();
  });

  test("handing out a ticket never moves the line back or lets tickets through on credit", () => {
    const idle = idleLine(4);
    expect(capacityReleaseIssueRestarts(idle, T0)).toBe(true);
    expect(capacityReleaseIssueRestarts(null, T0)).toBe(true);
    // The first ticket after idle restarts the line and goes straight through;
    // the restart's own ticket counts as the new pace's (its refusal is news).
    const first = issue(idle, T0);
    expect(capacityReleaseAdmittedThrough(first, T0)).toBe(5);
    expect(capacityReleaseRefusalCounts(first, 5, T0)).toBe(true);
    // A wave taken together read the same idle line; only the first issue
    // restarts it (the rest find its revision moved on) and the rest wait,
    // at the starting pace, never on the idle line's credit.
    let wave = first;
    for (let i = 0; i < 300; i += 1) wave = issue(wave, T0, idle);
    expect(wave.issuedThrough).toBe(305);
    expect(capacityReleaseAdmittedThrough(wave, T0)).toBe(5);
    expect(capacityReleaseAdmitsAtMs(wave, 6)).toBe(T0 + 2_000);
    expect(capacityReleaseAdmittedThrough(wave, T0 + 10_000)).toBe(10);
    // A moving line is not restarted: nothing already released moves back.
    expect(capacityReleaseIssueRestarts(wave, T0 + 10_000)).toBe(false);
  });

  test("a ticket from before the line's row was lost is not held behind anyone", () => {
    const restarted = { ...issue(idleLine(0), T0), issuedThrough: 3 };
    const read = { state: restarted, revision: 2, nowMs: T0 };
    expect(capacityReleaseAdmission(read, 3)).toMatchObject({ admitted: false });
    expect(capacityReleaseAdmission(read, 5_001)).toMatchObject({ admitted: true });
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
    // When the wait last slowed its line: kept when well formed, else read
    // as never slowed (the place itself still holds).
    const slowed = { ...valid, slowedAt: 1_700_000_000_000 };
    expect(sandboxCapacityWaitFromMetadata({ sandboxCapacityWaitV1: slowed })).toEqual(slowed);
    for (const slowedAt of [0, -5, 1.5, "1700000000000", null]) {
      expect(
        sandboxCapacityWaitFromMetadata({ sandboxCapacityWaitV1: { ...valid, slowedAt } }),
      ).toEqual(valid);
    }
    // How often it slowed the line, kept only with a well-formed instant.
    const twice = { ...slowed, slows: 2 };
    expect(sandboxCapacityWaitFromMetadata({ sandboxCapacityWaitV1: twice })).toEqual(twice);
    expect(
      sandboxCapacityWaitFromMetadata({ sandboxCapacityWaitV1: { ...slowed, slows: 0 } }),
    ).toEqual(slowed);
    expect(
      sandboxCapacityWaitFromMetadata({ sandboxCapacityWaitV1: { ...valid, slows: 2 } }),
    ).toEqual(valid);
  });

  test("a wait that keeps slowing its line does so ever more rarely, up to a bound", () => {
    const base = CAPACITY_RELEASE_LINE.turnSlowsOnceMs;
    expect(capacityReleaseTurnCooldownMs(undefined)).toBe(base);
    expect(capacityReleaseTurnCooldownMs(1)).toBe(base);
    expect(capacityReleaseTurnCooldownMs(2)).toBe(2 * base);
    expect(capacityReleaseTurnCooldownMs(3)).toBe(4 * base);
    for (const slows of [5, 40, Number.MAX_SAFE_INTEGER]) {
      expect(capacityReleaseTurnCooldownMs(slows)).toBe(
        CAPACITY_RELEASE_LINE.turnSlowCooldownMaxMs,
      );
    }
  });

  test("places in line never reach API callers, and other turn metadata does", () => {
    const turn = {
      id: "turn-1",
      metadata: {
        providerRecoveryReason: "sandbox_capacity_unavailable",
        sandboxCapacityWaitV1: {
          version: 1,
          backend: "compute",
          ticket: 9,
          executionGeneration: 2,
        },
        subscriptionCapacityReleaseV1: {
          version: 1,
          line: "subscription:codex:a",
          ticket: 4,
          executionGeneration: 2,
        },
      },
    } as unknown as SessionTurn;
    const visible = publicSessionTurn(turn);
    expect(visible.metadata).toEqual({ providerRecoveryReason: "sandbox_capacity_unavailable" });
    // The server's own copy is untouched.
    expect(turn.metadata).toHaveProperty("sandboxCapacityWaitV1");
    const plain = { id: "turn-2", metadata: { a: 1 } } as unknown as SessionTurn;
    expect(publicSessionTurn(plain)).toBe(plain);
  });

  test("a subscription line is one per provider and organization, and only a well-formed ticket is read", () => {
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
