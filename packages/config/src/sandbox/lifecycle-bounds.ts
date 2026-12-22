// Archive capture claims are also the admission/teardown fence around a
// provider snapshot. Keep a real settlement window after the provider request;
// a configured request timeout may never consume the entire durable claim.
export const SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS = 60 * 60_000;

export const SANDBOX_ARCHIVE_CAPTURE_SETTLEMENT_GRACE_MS = 10_000;

// Deadline rotation gives retained legacy commands a bounded stop window
// before capturing the still-running sandbox's current files.
export const SANDBOX_DEADLINE_COMMAND_STOP_GRACE_MS = 120_000;

export const SANDBOX_SNAPSHOT_MAX_TIMEOUT_MS =
  SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS - SANDBOX_ARCHIVE_CAPTURE_SETTLEMENT_GRACE_MS;

// Admission waits are observational: successful capture/teardown returns as
// soon as the DB fence clears. This ceiling only covers the unhealthy path. It
// allows one scheduled inventory and one complete successor claim without
// turning a recoverable lifecycle transition into a visible caller error. A
// dead holder's TTL is deliberately NOT included: admission cannot accelerate
// that proof, and the turn moves to durable recovery if holder quiescence takes
// longer than this observational wait. The outer cap remains an explicit
// request-resource boundary; successful transitions return immediately.
export const SANDBOX_LIFECYCLE_TRANSITION_MAX_WAIT_MS = 60 * 60_000;

export const SANDBOX_LIFECYCLE_RETRY_HANDOFF_GRACE_MS = 10_000;

// Workspace archive retirement (docs/workspace-archive-storage.md, "Retiring
// unreferenced archives"). An uploaded archive candidate can be published only
// while its capture claim is live (at most SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS
// after the claim that uploaded it started) or, after the box was lost
// mid-capture, within the late publication window that follows the late
// capture receipt (the database's LATE_CAPTURE_PUBLICATION_WINDOW_MS, defined
// as SANDBOX_LIFECYCLE_TRANSITION_MAX_WAIT_MS), plus the five minutes of clock
// skew the late decision delay allows for. No candidate older than this can
// still become a published locator.
export const SANDBOX_ARCHIVE_UNPUBLISHED_CANDIDATE_MAX_AGE_MS =
  SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS + SANDBOX_LIFECYCLE_TRANSITION_MAX_WAIT_MS + 5 * 60_000;

// The retirement sweep never considers an object younger than its minimum age,
// and the minimum age can never be set below this floor: at least twice the
// longest upload-to-publication window above (the database applies the same
// floor). The default is a day.
export const SANDBOX_ARCHIVE_RETIREMENT_MIN_AGE_FLOOR_MS = 6 * 60 * 60_000;

export const SANDBOX_ARCHIVE_RETIREMENT_DEFAULT_MIN_AGE_MS = 24 * 60 * 60_000;

// An unreferenced archive is deleted only after it stayed unreferenced this
// long (default a week, never under a day), which covers a database restored
// to an earlier point and gives operators a preview window.
export const SANDBOX_ARCHIVE_RETIREMENT_QUARANTINE_FLOOR_MS = 24 * 60 * 60_000;

export const SANDBOX_ARCHIVE_RETIREMENT_DEFAULT_QUARANTINE_MS = 7 * 24 * 60 * 60_000;

export const sandboxArchiveRetirementModes = ["off", "preview", "enforce"] as const;

export type SandboxArchiveRetirementMode = (typeof sandboxArchiveRetirementModes)[number];
