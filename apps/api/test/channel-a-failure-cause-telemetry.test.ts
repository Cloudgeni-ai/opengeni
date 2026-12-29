// An "unexpected" Channel-A failure must say which component refused it. A
// browser resume on a Connected Machine once failed with only reason
// "unexpected" and a generic 500, with no persisted cause anywhere.
import { describe, expect, test } from "bun:test";
import { HTTPException } from "hono/http-exception";
import { createObservability } from "@opengeni/observability";
import { SandboxOrganizationBoxLimitError, SandboxPaidComputeAdmissionError } from "@opengeni/db";
import {
  BrowserControlRequestError,
  BrowserControlTransportError,
  SynchronousCommandOutcomeUnknownError,
} from "@opengeni/runtime/sandbox";
import { machineControllerTracker } from "../src/sandbox/channel-a";
import { mapChannelAError, observeChannelAOperationFailure } from "../src/sandbox/channel-a/errors";
import { runChannelAReadWithFreshHandleRetry } from "../src/sandbox/channel-a/handle-cache";
import { type ChannelAServices } from "../src/sandbox/channel-a/types";

function observedLines(
  error: unknown,
  operation = "browser.resume",
  route: { backend: string; machineControllerFailures?: WeakSet<Error> } = {
    backend: "selfhosted",
  },
): { warnings: Record<string, unknown>[]; metrics: () => Promise<string> } {
  const observed: string[] = [];
  const warn = console.warn;
  console.warn = (message?: unknown) => observed.push(String(message));
  let metrics: () => Promise<string> = async () => "";
  try {
    const obs = createObservability(
      {
        serviceName: "opengeni",
        environment: "test",
        deploymentRevision: "revision-test",
        observabilityStructuredLogs: true,
        observabilityMetricsEnabled: true,
        observabilityOtlpHeaders: "",
      },
      { component: "api", now: () => 1 },
    );
    observeChannelAOperationFailure({ observability: obs } as unknown as ChannelAServices, {
      workspaceId: "1f9c9a34-0c7f-4f8f-9d64-0f2f7f4f2f11",
      sandboxGroupId: "2f9c9a34-0c7f-4f8f-9d64-0f2f7f4f2f22",
      ...route,
      operation,
      durationMs: 498,
      error,
    });
    metrics = () => obs.prometheusMetrics();
  } finally {
    console.warn = warn;
  }
  return {
    warnings: observed.map((line) => JSON.parse(line) as Record<string, unknown>),
    metrics,
  };
}

function observedWarnings(error: unknown, operation = "browser.resume"): Record<string, unknown>[] {
  return observedLines(error, operation).warnings;
}

async function failureSeries(error: unknown, operation: string): Promise<string[]> {
  const { warnings, metrics } = observedLines(error, operation);
  expect(warnings).toEqual([]);
  return (await metrics())
    .split("\n")
    .filter((line) => line.startsWith("opengeni_channel_a_operation_failures_total{"));
}

describe("Channel-A failure cause telemetry", () => {
  test("a compute admission refusal is counted as rejected with the status the route returns", async () => {
    const refusals: [unknown, number][] = [
      [new SandboxOrganizationBoxLimitError("workspace", "group", 3, "running"), 429],
      [new SandboxOrganizationBoxLimitError("workspace", "group", 0, "closed"), 403],
      [new SandboxPaidComputeAdmissionError("workspace", "group"), 402],
    ];
    for (const [refusal, status] of refusals) {
      const mapped = mapChannelAError(refusal);
      expect(mapped).toBeInstanceOf(HTTPException);
      expect((mapped as HTTPException).status).toBe(status);
      const failures = await failureSeries(refusal, "terminal.exec");
      expect(failures).toHaveLength(1);
      expect(failures[0]).toContain(
        `backend="selfhosted",op="terminal.exec",reason="request_rejected",status="${status}"`,
      );
    }
  });

  test("a controller's own 4xx refusal is counted as rejected, not as an unexpected 500", async () => {
    const stale = new BrowserControlRequestError(409, {
      code: "target_stale",
      message: "computer target changed",
      retryable: false,
    });
    const { warnings, metrics: render } = observedLines(stale, "computer.read");
    expect(warnings).toEqual([]);
    const failures = (await render())
      .split("\n")
      .filter((line) => line.startsWith("opengeni_channel_a_operation_failures_total{"));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain(
      'backend="selfhosted",op="computer.read",reason="request_rejected",status="409"',
    );
    expect(failures[0]).toEndWith(" 1");
  });

  for (const operation of ["computer.read", "browser.read"]) {
    test(`${operation} attributes a refused read to the selected controller, not the chat's home`, async () => {
      const refusal = new BrowserControlRequestError(503, {
        code: "resource_unavailable",
        message: "private window name",
        retryable: true,
      });
      const route = { backend: "modal", machineControllerFailures: new WeakSet<Error>() };
      const checkpoint = () => {};
      const track = machineControllerTracker(
        async (run) => await run(checkpoint),
        route.machineControllerFailures,
      );
      await expect(
        track(async (check) => {
          expect(check).toBe(checkpoint);
          throw refusal;
        }),
      ).rejects.toBe(refusal);
      for (const [error, backend] of [
        [refusal, "selfhosted"],
        [new BrowserControlRequestError(503, refusal.error), "modal"],
      ] as const) {
        const { warnings, metrics } = observedLines(error, operation, route);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatchObject({ backend, op: operation, causeStatus: 503 });
        expect(JSON.stringify(warnings)).not.toContain("private window name");
        const failures = (await metrics())
          .split("\n")
          .filter((line) => line.startsWith("opengeni_channel_a_operation_failures_total{"));
        expect(failures).toHaveLength(1);
        expect(failures[0]).toContain(`backend="${backend}",op="${operation}"`);
      }
    });
  }

  test("a failed handle refresh does not inherit the first controller's backend", async () => {
    const route = { backend: "modal", machineControllerFailures: new WeakSet<Error>() };
    const track = machineControllerTracker(
      async (run) => await run(() => {}),
      route.machineControllerFailures,
    );
    const lost = new BrowserControlTransportError("endpoint rotated");
    const refresh = new Error("could not refresh");
    await expect(
      runChannelAReadWithFreshHandleRetry(
        () =>
          track(async () => {
            throw lost;
          }),
        async () => {
          throw refresh;
        },
        { retryableError: (error) => error === lost },
      ),
    ).rejects.toBe(refresh);
    expect(route.machineControllerFailures.has(lost)).toBe(true);
    expect(observedLines(refresh, "computer.read", route).warnings[0]).toMatchObject({
      backend: "modal",
    });
  });

  test("an unexpected browser resume failure names the controller refusal", () => {
    const refusal = new BrowserControlRequestError(500, {
      code: "driver_failed",
      message: "profile /home/user/.config/browser failed",
      retryable: false,
    });
    const [line] = observedWarnings(refusal);
    expect(line).toMatchObject({
      message: "Channel-A operation failed",
      op: "browser.resume",
      reason: "unexpected",
      causeName: "BrowserControlRequestError",
      causeCode: "driver_failed",
      causeStatus: 500,
    });
    expect(JSON.stringify(line)).not.toContain("/home/user");
  });

  test("a plain programming error is still identified by its class only", () => {
    const [line] = observedWarnings(new TypeError("cannot read secret of undefined"));
    expect(line).toMatchObject({ reason: "unexpected", causeName: "TypeError" });
    expect(JSON.stringify(line)).not.toContain("secret");
  });

  test("a sandbox file publish whose internal command outcome is unknown names that cause", () => {
    const unknown = new SynchronousCommandOutcomeUnknownError(
      null,
      { stdout: "/workspace/private/output", stderr: "" },
      new Error("Command adapter cannot prove lossless separate output collection"),
    );
    const [line] = observedWarnings(unknown, "artifact.publish");
    expect(line).toMatchObject({
      message: "Channel-A operation failed",
      op: "artifact.publish",
      reason: "unexpected",
      causeName: "SynchronousCommandOutcomeUnknownError",
    });
    expect(JSON.stringify(line)).not.toContain("/workspace/private");
  });

  test("a wrapping 500 is looked through to its cause", () => {
    const wrapped = new HTTPException(500, {
      message: "BrowserSession request failed",
      cause: Object.assign(new Error("permission denied for table"), {
        name: "PostgresError",
        code: "42501",
      }),
    });
    const [line] = observedWarnings(wrapped, "computer.action");
    expect(line).toMatchObject({
      op: "computer.action",
      reason: "unexpected",
      causeName: "PostgresError",
      causeSqlState: "42501",
    });
  });
});
