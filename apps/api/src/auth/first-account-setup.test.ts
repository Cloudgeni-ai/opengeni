import { describe, expect, test } from "bun:test";

import { createFirstAccountSetupGate, firstAccountSetupCodeMatches } from "./first-account-setup";

const settings = { firstAccountSetupCode: "0123456789abcdef01234567" };

describe("first-account setup gate", () => {
  test("without the setting, no code is asked for and nothing is read", async () => {
    let reads = 0;
    const gate = createFirstAccountSetupGate({
      settings: {},
      accountsExist: async () => {
        reads += 1;
        return false;
      },
    });
    expect(await gate.required()).toBe(false);
    expect(reads).toBe(0);
  });

  test("asks until an account exists, then stops reading", async () => {
    let exists = false;
    let reads = 0;
    const gate = createFirstAccountSetupGate({
      settings,
      accountsExist: async () => {
        reads += 1;
        return exists;
      },
    });
    expect(await gate.required()).toBe(true);
    expect(await gate.required()).toBe(true);
    exists = true;
    expect(await gate.required()).toBe(false);
    exists = false;
    expect(await gate.required()).toBe(false);
    expect(reads).toBe(3);
  });

  test("a failed read is not taken as spent", async () => {
    let fail = true;
    const gate = createFirstAccountSetupGate({
      settings,
      accountsExist: async () => {
        if (fail) throw new Error("database unavailable");
        return false;
      },
    });
    await expect(gate.required()).rejects.toThrow("database unavailable");
    fail = false;
    expect(await gate.required()).toBe(true);
  });

  test("matches the code exactly, ignoring surrounding spaces", () => {
    expect(firstAccountSetupCodeMatches(settings, "0123456789abcdef01234567")).toBe(true);
    expect(firstAccountSetupCodeMatches(settings, " 0123456789abcdef01234567\n")).toBe(true);
    expect(firstAccountSetupCodeMatches(settings, "0123456789ABCDEF01234567")).toBe(false);
    expect(firstAccountSetupCodeMatches(settings, "0123456789abcdef0123456")).toBe(false);
    expect(firstAccountSetupCodeMatches(settings, undefined)).toBe(false);
    expect(firstAccountSetupCodeMatches(settings, 123)).toBe(false);
    expect(firstAccountSetupCodeMatches({}, "")).toBe(false);
  });
});
