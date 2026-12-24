import { describe, expect, test } from "bun:test";
import { getSettings, sessionArchiveMaxIdleDays } from "../src";

const maximum = (env: Record<string, string>) => sessionArchiveMaxIdleDays(getSettings(env));

describe("the longest idle time a workspace may choose", () => {
  test("is the deployment's own idle days unless a maximum is set", () => {
    expect(maximum({})).toBe(30);
    expect(maximum({ OPENGENI_SESSION_ARCHIVE_IDLE_DAYS: "14" })).toBe(14);
    expect(
      maximum({
        OPENGENI_SESSION_ARCHIVE_IDLE_DAYS: "14",
        OPENGENI_SESSION_ARCHIVE_MAX_IDLE_DAYS: "90",
      }),
    ).toBe(90);
  });

  test("is never below the standard, which workspaces without a choice follow", () => {
    expect(
      maximum({
        OPENGENI_SESSION_ARCHIVE_IDLE_DAYS: "30",
        OPENGENI_SESSION_ARCHIVE_MAX_IDLE_DAYS: "7",
      }),
    ).toBe(30);
  });
});
