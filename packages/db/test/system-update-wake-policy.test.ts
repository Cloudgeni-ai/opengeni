import { describe, expect, test } from "bun:test";
import { systemUpdateMayWakeSession } from "../src/system-update-wake-policy";

const base = { passive: false, waitHeld: false, goalStatus: null, sessionFailed: false };

describe("systemUpdateMayWakeSession", () => {
  test("a deferred kind rides with the next turn and never wakes", () => {
    for (const kind of ["child_progress", "child_paused", "child_requires_action_resolved"]) {
      expect(
        systemUpdateMayWakeSession({ ...base, kind, waitHeld: true, goalStatus: "active" }),
      ).toBe(false);
    }
  });

  test("a command result wakes only a held wait, never as a passive notice or a failed session", () => {
    const kind = "background_command_result";
    expect(systemUpdateMayWakeSession({ ...base, kind })).toBe(false);
    expect(systemUpdateMayWakeSession({ ...base, kind, goalStatus: "active" })).toBe(false);
    expect(systemUpdateMayWakeSession({ ...base, kind, waitHeld: true })).toBe(true);
    expect(systemUpdateMayWakeSession({ ...base, kind, waitHeld: true, passive: true })).toBe(
      false,
    );
    expect(systemUpdateMayWakeSession({ ...base, kind, waitHeld: true, sessionFailed: true })).toBe(
      false,
    );
  });

  test("a child notice wakes only under open authority", () => {
    const result = "child_terminal_result";
    const question = "child_requires_action";
    expect(systemUpdateMayWakeSession({ ...base, kind: result })).toBe(true);
    expect(systemUpdateMayWakeSession({ ...base, kind: question })).toBe(true);
    expect(systemUpdateMayWakeSession({ ...base, kind: result, goalStatus: "active" })).toBe(true);
    expect(systemUpdateMayWakeSession({ ...base, kind: result, goalStatus: "completed" })).toBe(
      false,
    );
    expect(systemUpdateMayWakeSession({ ...base, kind: question, goalStatus: "completed" })).toBe(
      true,
    );
    expect(systemUpdateMayWakeSession({ ...base, kind: question, goalStatus: "paused" })).toBe(
      false,
    );
    expect(
      systemUpdateMayWakeSession({ ...base, kind: result, goalStatus: "paused", waitHeld: true }),
    ).toBe(true);
    expect(
      systemUpdateMayWakeSession({
        ...base,
        kind: result,
        goalStatus: "active",
        sessionFailed: true,
      }),
    ).toBe(false);
  });

  test("other immediate input always wakes", () => {
    expect(
      systemUpdateMayWakeSession({ ...base, kind: "agent_steer_instruction", sessionFailed: true }),
    ).toBe(true);
  });
});
