import { describe, expect, test } from "bun:test";

import {
  RETAINED_PROCESS_BINDING_QUARANTINE_AFTER_ATTEMPTS,
  RETAINED_PROCESS_BINDING_QUARANTINE_RETRY_MS,
} from "../src/activities/sandbox-lease/limits";
import { retainedProcessReconciliationDeferral } from "../src/activities/sandbox-lease/retained-processes";

const settings = { sandboxLeaseReaperPeriodMs: 30_000 };

describe("retained-process binding quarantine", () => {
  test("quarantines repeated binding failures without manufacturing terminal proof", () => {
    for (const outcome of ["provider_binding_missing", "provider_binding_mismatch"] as const) {
      expect(
        retainedProcessReconciliationDeferral(
          settings,
          { reconcileAttempts: RETAINED_PROCESS_BINDING_QUARANTINE_AFTER_ATTEMPTS },
          outcome,
        ),
      ).toEqual({
        durableOutcome: `quarantined_${outcome}`,
        metricOutcome:
          outcome === "provider_binding_missing"
            ? "quarantined_binding_missing"
            : "quarantined_binding_mismatch",
        retryAfterMs: RETAINED_PROCESS_BINDING_QUARANTINE_RETRY_MS,
        quarantined: true,
      });
    }
  });

  test("keeps early and transient observations on bounded exponential retry", () => {
    expect(
      retainedProcessReconciliationDeferral(
        settings,
        { reconcileAttempts: RETAINED_PROCESS_BINDING_QUARANTINE_AFTER_ATTEMPTS - 1 },
        "provider_binding_missing",
      ),
    ).toEqual({
      durableOutcome: "provider_binding_missing",
      metricOutcome: "provider_binding_missing",
      retryAfterMs: 240_000,
      quarantined: false,
    });
    expect(
      retainedProcessReconciliationDeferral(
        settings,
        { reconcileAttempts: RETAINED_PROCESS_BINDING_QUARANTINE_AFTER_ATTEMPTS + 10 },
        "provider_timeout",
      ),
    ).toEqual({
      durableOutcome: "provider_timeout",
      metricOutcome: "provider_timeout",
      retryAfterMs: 300_000,
      quarantined: false,
    });
  });

  test("rechecks a stopped command that is still exiting at the reaper cadence", () => {
    const attempts = { reconcileAttempts: 4 };
    expect(
      retainedProcessReconciliationDeferral(settings, attempts, "provider_running").retryAfterMs,
    ).toBe(240_000);
    expect(
      retainedProcessReconciliationDeferral(settings, attempts, "provider_running", false, true)
        .retryAfterMs,
    ).toBe(30_000);
    // A failing provider still backs off while a stop is pending.
    expect(
      retainedProcessReconciliationDeferral(settings, attempts, "provider_error", false, true)
        .retryAfterMs,
    ).toBe(240_000);
  });
});
