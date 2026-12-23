import { expect, test } from "bun:test";
import { reportSessionUsageRecordingFailure } from "../src/domain/sessions/usage";

test("session create usage-recording warnings omit identifiers and exact errors", () => {
  const sentinel = "SECRET_SENTINEL_123_workspace_session_turn";
  const warnings: unknown[][] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args);
  try {
    reportSessionUsageRecordingFailure(
      undefined,
      Object.assign(new Error(`usage backend failed: ${sentinel}`), {
        workspaceId: sentinel,
        sessionId: sentinel,
      }),
      { workspaceId: sentinel, sessionId: sentinel },
    );
  } finally {
    console.warn = originalWarn;
  }

  expect(warnings).toEqual([
    [
      "[sessions] usage recording failed after committed session create; returning committed outcome",
      {
        errorClass: "UsageRecordingError",
        errorCode: "session_create_usage_recording_failed",
        origin: "core",
      },
    ],
  ]);
  expect(JSON.stringify(warnings)).not.toContain(sentinel);
});

test("a missing usage record is an error that names the session and keeps its cause", () => {
  const errors: unknown[][] = [];
  const cause = new Error("refused");
  reportSessionUsageRecordingFailure({ error: (...args) => errors.push(args) }, cause, {
    workspaceId: "workspace",
    sessionId: "session",
  });
  expect(errors).toEqual([
    [
      "session usage recording failed after committed create",
      {
        workspaceId: "workspace",
        sessionId: "session",
        errorCode: "session_create_usage_recording_failed",
        error: cause,
      },
    ],
  ]);
});
