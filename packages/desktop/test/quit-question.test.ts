import { describe, expect, test } from "bun:test";

import { asksBeforeQuitting, type ComputerSummary } from "../src/main/quit-question";

const serving: ComputerSummary = {
  installed: true,
  connected: true,
  running: true,
  reconnecting: false,
  needsReconnect: false,
  needsPermissions: false,
  missingPermissions: [],
  management: "app",
};
const never = () => new Promise<ComputerSummary>(() => undefined);

describe("the question before quitting", () => {
  test("is asked while agents can use this computer", async () => {
    expect(await asksBeforeQuitting(async () => serving, null, 1_000)).toBe(true);
  });

  test("isn't asked when quitting changes nothing for them", async () => {
    for (const change of [
      { running: false },
      { management: "service" as const },
      { handsBackOnQuit: true },
      { needsPermissions: true },
    ]) {
      const read = async () => ({ ...serving, ...change });
      expect(await asksBeforeQuitting(read, serving, 1_000)).toBe(false);
    }
  });

  test("goes by the last known state when the agent doesn't answer in time", async () => {
    expect(await asksBeforeQuitting(never, serving, 10)).toBe(true);
    expect(await asksBeforeQuitting(never, { ...serving, running: false }, 10)).toBe(false);
    const failing = () => Promise.reject(new Error("no agent"));
    expect(await asksBeforeQuitting(failing, serving, 1_000)).toBe(true);
  });

  test("isn't asked when nothing is known", async () => {
    expect(await asksBeforeQuitting(never, null, 10)).toBe(false);
  });
});
