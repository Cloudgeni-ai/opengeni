import { describe, expect, test } from "bun:test";
import { SessionRealtimeConflictError } from "@opengeni/db";
import { ApiHttpError } from "../src/http/api-error";
import { sessionRealtimeHttpError } from "../src/routes/sessions/realtime";

describe("session realtime conflict responses", () => {
  test("say what a person can do instead of naming internal ownership state", () => {
    const active = sessionRealtimeHttpError(
      new SessionRealtimeConflictError(
        "REALTIME_ACTIVE",
        "Session already has an active realtime owner",
      ),
    );
    expect(active.status).toBe(409);
    expect(active.message).toBe(
      "Voice is already on for this session in another tab or window. End it there, or try again in a minute.",
    );
    expect(
      sessionRealtimeHttpError(
        new SessionRealtimeConflictError(
          "CONTROL_NOT_ACTIVE",
          "Session control must be active before realtime starts",
        ),
      ).message,
    ).toBe("Resume this session to start voice.");
  });

  test("carry a stable reason that clients word in their own language", () => {
    const active = sessionRealtimeHttpError(
      new SessionRealtimeConflictError(
        "REALTIME_ACTIVE",
        "Session already has an active realtime owner",
      ),
    );
    expect(active).toBeInstanceOf(ApiHttpError);
    expect(active).toMatchObject({
      code: "conflict",
      retryable: false,
      details: { reason: "realtime_active" },
    });
    expect(
      sessionRealtimeHttpError(
        new SessionRealtimeConflictError("SESSION_CANCELLED", "Session was cancelled"),
      ),
    ).toMatchObject({ status: 409, details: { reason: "session_cancelled" } });
    expect(
      sessionRealtimeHttpError(
        new SessionRealtimeConflictError("REALTIME_NOT_FOUND", "Realtime mode not found"),
      ),
    ).toMatchObject({ status: 404, code: "not_found", details: { reason: "realtime_not_found" } });
  });

  test("keeps protocol conflicts and missing modes unchanged", () => {
    const missing = sessionRealtimeHttpError(
      new SessionRealtimeConflictError("REALTIME_NOT_FOUND", "Realtime mode not found"),
    );
    expect(missing.status).toBe(404);
    expect(missing.message).toBe("Realtime mode not found");
    expect(
      sessionRealtimeHttpError(
        new SessionRealtimeConflictError(
          "REALTIME_VERSION_CHANGED",
          "Realtime lease version changed",
        ),
      ).message,
    ).toBe("Realtime lease version changed");
  });
});
