import { describe, expect, test } from "bun:test";
import {
  dependencyWaitStartedAt,
  isDependencyWait,
  PROVIDER_RECOVERY_SUSPENDED_AT,
  recoverProviderClockAfterDependencyWait,
} from "@opengeni/db/provider-recovery-clock";
import {
  MAX_AUTOMATIC_PROVIDER_RECOVERIES,
  providerRecoveryLimit,
  providerRecoveryResult,
} from "../src/activities/agent-turn/errors/provider-recovery";
import { OBJECT_STORAGE_UNAVAILABLE_CODE } from "../src/activities/agent-turn/errors";
import { agentRunFailurePayload } from "../src/activities/agent-turn/errors/failure-payload";
import {
  MAX_OBJECT_STORAGE_UNAVAILABLE_DELAY_MS,
  objectStorageWaitDelayMs,
  validProviderOverloadRecoveryDelay,
} from "../src/activities/agent-turn/provider-recovery-policy";
import {
  RetainedAttachmentUnavailableError,
  RetainedAttachmentUnreadableError,
  RetainedObjectMissingError,
  retainedAttachmentReadError,
  retainedAttachmentReadFailure,
} from "../src/activities/retained-image-unavailable";

const unreachable = () =>
  Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9000"), { code: "ECONNREFUSED" });
const timedOut = () => Object.assign(new Error("socket hang up"), { code: "ETIMEDOUT" });
const denied = () =>
  Object.assign(new Error("Access Denied"), {
    name: "AccessDenied",
    $metadata: { httpStatusCode: 403 },
  });
// What the S3 client throws when the SDK's hourly web identity renewal gets a
// passing STS answer (HTTP 400), and when a session token expired.
const renewalFailed = () =>
  Object.assign(new Error("synthetic"), {
    name: "IDPCommunicationErrorException",
    $fault: "client",
    $metadata: { httpStatusCode: 400 },
  });
const tokenExpired = () =>
  Object.assign(new Error("The provided token has expired."), {
    name: "ExpiredToken",
    Code: "ExpiredToken",
    $fault: "client",
    $metadata: { httpStatusCode: 400 },
  });

describe("object storage wait policy", () => {
  test("an unreachable store is a dependency wait with no retry budget", () => {
    expect(isDependencyWait(OBJECT_STORAGE_UNAVAILABLE_CODE)).toBe(true);
    expect(providerRecoveryLimit(OBJECT_STORAGE_UNAVAILABLE_CODE)).toBeUndefined();
    // Unknown causes keep the bounded retries they had.
    expect(isDependencyWait("retained_attachment_unavailable")).toBe(false);
    expect(providerRecoveryLimit("retained_attachment_unavailable")).toBe(
      MAX_AUTOMATIC_PROVIDER_RECOVERIES,
    );
  });

  test("retries start quickly and settle at about a minute, timed from when the wait began", () => {
    expect(objectStorageWaitDelayMs(0)).toBe(2_000);
    expect(objectStorageWaitDelayMs(1_999)).toBe(2_000);
    expect(objectStorageWaitDelayMs(2_000)).toBe(5_000);
    expect(objectStorageWaitDelayMs(7_000)).toBe(15_000);
    expect(objectStorageWaitDelayMs(22_000)).toBe(30_000);
    expect(objectStorageWaitDelayMs(52_000)).toBe(60_000);
    expect(objectStorageWaitDelayMs(6 * 60 * 60_000)).toBe(60_000);
    expect(objectStorageWaitDelayMs(Number.NaN)).toBe(2_000);
    expect(objectStorageWaitDelayMs(-5)).toBe(2_000);
  });

  test("a turn keeps recovering long past the old five-retry budget", () => {
    const startedAt = Date.parse("2026-01-01T00:00:00Z");
    for (const [attemptNumber, waitedMs, delay] of [
      [1, 0, 2_000],
      [MAX_AUTOMATIC_PROVIDER_RECOVERIES + 1, 3 * 60_000, 60_000],
      [500, 24 * 60 * 60_000, 60_000],
    ] as const) {
      const result = providerRecoveryResult({
        failureCode: OBJECT_STORAGE_UNAVAILABLE_CODE,
        attemptNumber,
        dependencyWaitStartedAt: startedAt,
        now: startedAt + waitedMs,
        jitterSample: 0,
      });
      expect(result).toEqual({ status: "recovering", continueDelayMs: delay });
    }
    // Without a recorded start (the first failure) it starts at the beginning.
    expect(
      providerRecoveryResult({ failureCode: OBJECT_STORAGE_UNAVAILABLE_CODE, attemptNumber: 1 }),
    ).toEqual({ status: "recovering", continueDelayMs: 2_000 });
  });

  test("turns waiting on the same store are spread, and the workflow accepts every delay", () => {
    const startedAt = 1_000_000;
    for (const sample of [0, 0.5, 1]) {
      for (const waited of [0, 10_000, 60_000, 10 * 60_000]) {
        const result = providerRecoveryResult({
          failureCode: OBJECT_STORAGE_UNAVAILABLE_CODE,
          attemptNumber: 1,
          dependencyWaitStartedAt: startedAt,
          now: startedAt + waited,
          jitterSample: sample,
        });
        if (result.status !== "recovering") throw new Error("expected a recovering result");
        expect(result.continueDelayMs).toBeGreaterThanOrEqual(objectStorageWaitDelayMs(waited));
        expect(result.continueDelayMs).toBeLessThanOrEqual(MAX_OBJECT_STORAGE_UNAVAILABLE_DELAY_MS);
        expect(
          validProviderOverloadRecoveryDelay(
            OBJECT_STORAGE_UNAVAILABLE_CODE,
            result.continueDelayMs,
          ),
        ).toBe(true);
      }
    }
    expect(validProviderOverloadRecoveryDelay(OBJECT_STORAGE_UNAVAILABLE_CODE, undefined)).toBe(
      true,
    );
    expect(validProviderOverloadRecoveryDelay(OBJECT_STORAGE_UNAVAILABLE_CODE, 0)).toBe(false);
    expect(
      validProviderOverloadRecoveryDelay(
        OBJECT_STORAGE_UNAVAILABLE_CODE,
        MAX_OBJECT_STORAGE_UNAVAILABLE_DELAY_MS + 1,
      ),
    ).toBe(false);
  });

  test("the wait clock starts on the first storage wait and survives replacement attempts", () => {
    const first = recoverProviderClockAfterDependencyWait(
      {},
      OBJECT_STORAGE_UNAVAILABLE_CODE,
      new Date("2026-01-01T00:00:00Z"),
    );
    const later = recoverProviderClockAfterDependencyWait(
      first,
      OBJECT_STORAGE_UNAVAILABLE_CODE,
      new Date("2026-01-01T00:10:00Z"),
    );
    expect(later[PROVIDER_RECOVERY_SUSPENDED_AT]).toBe("2026-01-01T00:00:00.000Z");
    expect(dependencyWaitStartedAt(later)).toBe(Date.parse("2026-01-01T00:00:00Z"));
    expect(dependencyWaitStartedAt({})).toBeUndefined();
    expect(dependencyWaitStartedAt({ [PROVIDER_RECOVERY_SUSPENDED_AT]: "nonsense" })).toBe(
      undefined,
    );
  });
});

describe("retained file read failures", () => {
  test("each cause becomes the outcome it deserves", () => {
    const down = retainedAttachmentReadError(["a"], unreachable());
    expect(down).toBeInstanceOf(RetainedAttachmentUnavailableError);
    expect((down as RetainedAttachmentUnavailableError).storageUnreachable).toBe(true);
    expect(agentRunFailurePayload(down)).toMatchObject({
      code: OBJECT_STORAGE_UNAVAILABLE_CODE,
      retryable: true,
    });

    const unknown = retainedAttachmentReadError(["a"], new Error("something odd"));
    expect((unknown as RetainedAttachmentUnavailableError).storageUnreachable).toBe(false);
    expect(agentRunFailurePayload(unknown)).toMatchObject({
      code: "retained_attachment_unavailable",
      retryable: true,
    });

    const missing = retainedAttachmentReadError(["a"], new RetainedObjectMissingError());
    expect((missing as RetainedAttachmentUnreadableError).reason).toBe("missing");
    const refused = retainedAttachmentReadError(["a"], denied());
    expect((refused as RetainedAttachmentUnreadableError).reason).toBe("refused");
    for (const permanent of [missing, refused]) {
      expect(agentRunFailurePayload(permanent)).toMatchObject({
        code: "retained_attachment_unreadable",
        retryable: false,
      });
      // Wrapped by the runner, the outcome stays the same.
      expect(
        agentRunFailurePayload(new Error("Failed to run the turn", { cause: permanent })).code,
      ).toBe("retained_attachment_unreadable");
    }
    // Messages that can reach people never carry file ids.
    for (const error of [down, unknown, missing, refused]) {
      expect(error.message).not.toContain('"a"');
      expect(agentRunFailurePayload(error).error).not.toContain("ECONNREFUSED");
    }
  });

  test("expired or unrenewed credentials keep the bounded retries instead of failing as refused", () => {
    for (const error of [renewalFailed(), tokenExpired()]) {
      const read = retainedAttachmentReadError(["a"], error);
      expect(read).toBeInstanceOf(RetainedAttachmentUnavailableError);
      expect((read as RetainedAttachmentUnavailableError).storageUnreachable).toBe(false);
      expect(agentRunFailurePayload(read)).toMatchObject({
        code: "retained_attachment_unavailable",
        retryable: true,
      });
    }
    // Combined with a read that is down, the turn retries a few times rather than wait.
    const mixed = retainedAttachmentReadFailure([
      { fileId: "a", error: unreachable() },
      { fileId: "b", error: renewalFailed() },
    ]);
    expect(agentRunFailurePayload(mixed).code).toBe("retained_attachment_unavailable");
  });

  test("several failed reads: a permanent one fails, and the turn waits only when all say unreachable", () => {
    const allDown = retainedAttachmentReadFailure([
      { fileId: "a", error: unreachable() },
      { fileId: "b", error: timedOut() },
    ]);
    expect(allDown).toBeInstanceOf(RetainedAttachmentUnavailableError);
    expect(allDown.fileIds).toEqual(["a", "b"]);
    expect((allDown as RetainedAttachmentUnavailableError).storageUnreachable).toBe(true);

    const mixed = retainedAttachmentReadFailure([
      { fileId: "a", error: unreachable() },
      { fileId: "b", error: new Error("something odd") },
    ]);
    expect((mixed as RetainedAttachmentUnavailableError).storageUnreachable).toBe(false);
    expect(agentRunFailurePayload(mixed).code).toBe("retained_attachment_unavailable");

    const withMissing = retainedAttachmentReadFailure([
      { fileId: "a", error: unreachable() },
      { fileId: "b", error: new RetainedObjectMissingError() },
    ]);
    expect(withMissing).toBeInstanceOf(RetainedAttachmentUnreadableError);
    expect(withMissing.fileIds).toEqual(["b"]);

    // A read that failed without an error (an older reader) keeps the old behavior.
    const noCause = retainedAttachmentReadFailure([{ fileId: "a", error: undefined }]);
    expect(agentRunFailurePayload(noCause).code).toBe("retained_attachment_unavailable");
  });
});
