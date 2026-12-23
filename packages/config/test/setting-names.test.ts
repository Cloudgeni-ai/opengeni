import { describe, expect, test } from "bun:test";
import { getSettings, settingNamesInError } from "../src/index";

function namesFor(environment: Record<string, string>): string[] {
  try {
    getSettings({ ...environment });
  } catch (error) {
    return settingNamesInError(error);
  }
  throw new Error("expected these settings to be refused");
}

describe("settings named by a start-up error", () => {
  test("names the variable a schema refused", () => {
    expect(namesFor({ OPENGENI_NATS_CLUSTER_SIZE: "three" })).toContain(
      "OPENGENI_NATS_CLUSTER_SIZE",
    );
  });

  test("names a variable from the message of an error or its cause", () => {
    getSettingsOnce();
    const inner = new Error("OPENGENI_SANDBOX_BACKEND is not usable here");
    expect(settingNamesInError(inner)).toEqual(["OPENGENI_SANDBOX_BACKEND"]);
    expect(settingNamesInError(new Error("start failed", { cause: inner }))).toEqual([
      "OPENGENI_SANDBOX_BACKEND",
    ]);
  });

  test("never repeats text that is not a known setting name", () => {
    getSettingsOnce();
    expect(
      settingNamesInError(new Error("refused value OPENGENI_PRIVATE_CANARY and sk-secret")),
    ).toEqual([]);
    expect(settingNamesInError({ issues: [{ path: ["privateCanary"] }] })).toEqual([]);
    expect(
      settingNamesInError(
        Object.assign(new Error("x"), { issues: [{ path: ["privateCanary"] }, null] }),
      ),
    ).toEqual([]);
  });

  test("ends on a cause that points back at itself", () => {
    const error = new Error("loop");
    error.cause = error;
    expect(settingNamesInError(error)).toEqual([]);
  });
});

function getSettingsOnce(): void {
  try {
    getSettings({});
  } catch {
    // Only the names the loader reads matter here.
  }
}
