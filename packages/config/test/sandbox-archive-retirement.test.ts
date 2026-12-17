import { describe, expect, test } from "bun:test";
import {
  SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS,
  SANDBOX_ARCHIVE_RETIREMENT_DEFAULT_MIN_AGE_MS,
  SANDBOX_ARCHIVE_RETIREMENT_DEFAULT_QUARANTINE_MS,
  SANDBOX_ARCHIVE_RETIREMENT_MIN_AGE_FLOOR_MS,
  SANDBOX_ARCHIVE_RETIREMENT_QUARANTINE_FLOOR_MS,
  SANDBOX_ARCHIVE_UNPUBLISHED_CANDIDATE_MAX_AGE_MS,
  SANDBOX_LIFECYCLE_TRANSITION_MAX_WAIT_MS,
  getSettings,
} from "../src";

describe("sandbox archive retirement settings", () => {
  test("default to off with a day's minimum age and a week's quarantine", () => {
    const settings = withEnv({}, getSettings);
    expect(settings.sandboxArchiveRetirement).toBe("off");
    expect(settings.sandboxArchiveRetirementMinAgeMs).toBe(24 * 60 * 60_000);
    expect(settings.sandboxArchiveRetirementQuarantineMs).toBe(7 * 24 * 60 * 60_000);
  });

  test("read the mode, minimum age and quarantine from the environment", () => {
    const settings = withEnv(
      {
        OPENGENI_SANDBOX_ARCHIVE_RETIREMENT: "preview",
        OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_MIN_AGE_MS: String(12 * 60 * 60_000),
        OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_QUARANTINE_MS: String(3 * 24 * 60 * 60_000),
      },
      getSettings,
    );
    expect(settings.sandboxArchiveRetirement).toBe("preview");
    expect(settings.sandboxArchiveRetirementMinAgeMs).toBe(12 * 60 * 60_000);
    expect(settings.sandboxArchiveRetirementQuarantineMs).toBe(3 * 24 * 60 * 60_000);
    expect(
      withEnv({ OPENGENI_SANDBOX_ARCHIVE_RETIREMENT: "enforce" }, getSettings)
        .sandboxArchiveRetirement,
    ).toBe("enforce");
  });

  test("refuse an unknown mode, a minimum age under its floor and a quarantine under a day", () => {
    expect(() => withEnv({ OPENGENI_SANDBOX_ARCHIVE_RETIREMENT: "delete" }, getSettings)).toThrow();
    expect(() =>
      withEnv(
        {
          OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_MIN_AGE_MS: String(
            SANDBOX_ARCHIVE_RETIREMENT_MIN_AGE_FLOOR_MS - 1,
          ),
        },
        getSettings,
      ),
    ).toThrow();
    expect(() =>
      withEnv(
        {
          OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_QUARANTINE_MS: String(
            SANDBOX_ARCHIVE_RETIREMENT_QUARANTINE_FLOOR_MS - 1,
          ),
        },
        getSettings,
      ),
    ).toThrow();
  });

  test("the minimum age always exceeds the longest upload-to-publication window", () => {
    // A candidate is published within its capture claim (at most the capture
    // timeout) or within the late publication window after a late capture
    // receipt (the lifecycle transition wait), plus five minutes of skew.
    expect(SANDBOX_ARCHIVE_UNPUBLISHED_CANDIDATE_MAX_AGE_MS).toBe(
      SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS +
        SANDBOX_LIFECYCLE_TRANSITION_MAX_WAIT_MS +
        5 * 60_000,
    );
    expect(SANDBOX_ARCHIVE_UNPUBLISHED_CANDIDATE_MAX_AGE_MS).toBe(125 * 60_000);
    expect(SANDBOX_ARCHIVE_RETIREMENT_MIN_AGE_FLOOR_MS).toBeGreaterThanOrEqual(
      2 * SANDBOX_ARCHIVE_UNPUBLISHED_CANDIDATE_MAX_AGE_MS,
    );
    expect(SANDBOX_ARCHIVE_RETIREMENT_DEFAULT_MIN_AGE_MS).toBeGreaterThanOrEqual(
      SANDBOX_ARCHIVE_RETIREMENT_MIN_AGE_FLOOR_MS,
    );
    expect(SANDBOX_ARCHIVE_RETIREMENT_DEFAULT_QUARANTINE_MS).toBeGreaterThanOrEqual(
      SANDBOX_ARCHIVE_RETIREMENT_QUARANTINE_FLOOR_MS,
    );
  });
});

function withEnv<T>(env: NodeJS.ProcessEnv, run: () => T): T {
  const original = process.env;
  process.env = { ...env };
  try {
    return run();
  } finally {
    process.env = original;
  }
}
