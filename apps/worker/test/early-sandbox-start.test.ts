import { expect, spyOn, test } from "bun:test";
import { SandboxLeaseSupersededError, SandboxOrganizationBoxLimitError } from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import { joinEarlySandboxStart } from "../src/activities/agent-turn/early-sandbox-start";
import { createTurnSandboxProvisioner } from "../src/activities/agent-turn/sandbox-provision";
import { SandboxProvisionStageError } from "../src/sandbox-resume/readiness";

const METRIC = "opengeni_sandbox_early_start_misses_total";

async function observe(
  run: (
    join: (operation: Promise<string>, signal?: AbortSignal) => Promise<string>,
    calls: { ready: string[]; retryable: number; disposed: string[] },
  ) => Promise<void>,
  spoil?: (observability: ReturnType<typeof createObservability>) => void,
) {
  const observability = createObservability(testSettings({ observabilityStructuredLogs: true }), {
    component: "worker",
  });
  spoil?.(observability);
  const lines: { level: string; line: string }[] = [];
  const spies = (["log", "info", "warn", "error"] as const).map((level) =>
    spyOn(console, level).mockImplementation((line?: unknown) => {
      lines.push({ level, line: String(line) });
    }),
  );
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => void unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  const calls = { ready: [] as string[], retryable: 0, disposed: [] as string[] };
  try {
    await run(
      (operation, signal = new AbortController().signal) =>
        joinEarlySandboxStart(operation, {
          signal,
          disposeLateResult: (box) => void calls.disposed.push(box),
          onRetryable: () => {
            calls.retryable += 1;
          },
          onReady: (box) => calls.ready.push(box),
          observability,
          backend: "modal",
          workspaceId: "raw-workspace",
          sessionId: "raw-session",
          attemptId: "raw-attempt",
          sandboxGroupId: "raw-group",
        }),
      calls,
    );
    await Bun.sleep(5);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    for (const spy of spies) spy.mockRestore();
  }
  const series = (await observability.prometheusMetrics())
    .split("\n")
    .filter((line) => line.startsWith(`${METRIC}{`));
  const logged = lines.map(({ line }) => JSON.parse(line) as Record<string, unknown>);
  expect(unhandled).toEqual([]);
  return { series, logged, text: lines.map(({ line }) => line).join("\n"), calls };
}

test("a failed background start warns and counts once, even when the turn joins it later", async () => {
  const failure = new SandboxProvisionStageError("create", new Error("raw-provider secret text"));
  const seen = await observe(async (join) => {
    const joined = join(Promise.reject(failure));
    await Bun.sleep(1);
    // The first sandbox operation still gets the same failure.
    await expect(createTurnSandboxProvisioner(() => joined).get()).rejects.toBe(failure);
  });
  expect(seen.series).toHaveLength(1);
  expect(seen.series[0]).toContain('backend="modal"');
  expect(seen.series[0]).toContain('reason="create"');
  expect(seen.series[0]).toContain('stage="create"');
  expect(seen.series[0]).toEndWith(" 1");
  expect(seen.logged).toHaveLength(1);
  expect(seen.logged[0]).toMatchObject({
    level: "warn",
    message: "early sandbox start did not complete",
    backend: "modal",
    reason: "create",
    sandboxStartStage: "create",
    failureCode: "create_failed",
    durationMs: expect.any(Number),
    sandboxLeaseKey: expect.stringMatching(/^slk_[0-9a-f]{32}$/),
    correlationId: expect.stringMatching(/^turn_[0-9a-f]{32}$/),
  });
  expect(seen.text + seen.series.join("")).not.toContain("raw-");
  expect(seen.calls).toEqual({ ready: [], retryable: 0, disposed: [] });
});

test("a provider transport fault logs a fixed code, never the provider's diagnostic", async () => {
  const fault = Object.assign(new Error("raw-provider connect failed"), {
    code: "ETIMEDOUT",
    status: 14,
  });
  const seen = await observe(async (join) => {
    await join(Promise.reject(new SandboxProvisionStageError("create", fault))).catch(() => {});
  });
  expect(seen.logged).toHaveLength(1);
  expect(seen.logged[0]).toMatchObject({
    reason: "provider_transport",
    failureCode: "provider_transport_fault",
  });
  expect(seen.text + seen.series.join("")).not.toMatch(/ETIMEDOUT|raw-/);
});

test.each([
  ["closed", "sandbox_compute_unavailable", "unknown"],
  ["fleet_busy", "sandbox_capacity_unpaid_busy", "unknown"],
  ["card_required", "sandbox_card_required", "card_required"],
] as const)(
  "a plan refusal (%s) is named in the log, not in the labels",
  async (why, code, reason) => {
    const refusal = new SandboxOrganizationBoxLimitError("raw-workspace", "raw-group", 0, why);
    const seen = await observe(async (join) => {
      await join(Promise.reject(new Error("raw-wrapper", { cause: refusal }))).catch(() => {});
    });
    expect(seen.logged).toHaveLength(1);
    expect(seen.logged[0]).toMatchObject({ level: "warn", reason, failureCode: code });
    expect(seen.series).toHaveLength(1);
    expect(seen.series[0]).toContain(`reason="${reason}"`);
    expect(seen.text + seen.series.join("")).not.toContain("raw-");
  },
);

test("a start cancelled with its turn is counted as cancelled and logs nothing", async () => {
  const seen = await observe(async (join) => {
    const turn = new AbortController();
    const joined = join(new Promise<string>(() => {}), turn.signal);
    turn.abort(new Error("turn ended"));
    await expect(joined).rejects.toMatchObject({ name: "TurnOperationCancelledError" });
  });
  expect(seen.logged).toEqual([]);
  expect(seen.series).toHaveLength(1);
  expect(seen.series[0]).toContain('reason="cancelled"');
  expect(seen.series[0]).toContain('stage="unknown"');
});

test("a failure just before the turn ends is still reported as a failure", async () => {
  const seen = await observe(async (join) => {
    const turn = new AbortController();
    const joined = join(
      Promise.reject(new SandboxProvisionStageError("resume", new Error("x"))),
      turn.signal,
    );
    // The failure has settled, but is not reported yet, when the turn ends.
    await Promise.resolve();
    await Promise.resolve();
    turn.abort();
    await joined.catch(() => {});
  });
  expect(seen.logged[0]).toMatchObject({ level: "warn", failureCode: "resume_failed" });
});

test("an expected lifecycle transition is counted, logged as info and left retryable", async () => {
  const superseded = Object.create(
    SandboxLeaseSupersededError.prototype,
  ) as SandboxLeaseSupersededError;
  const seen = await observe(async (join) => {
    await expect(join(Promise.reject(superseded))).rejects.toBe(superseded);
  });
  expect(seen.calls.retryable).toBe(1);
  expect(seen.logged).toHaveLength(1);
  expect(seen.logged[0]).toMatchObject({
    level: "info",
    reason: "lease_superseded",
    failureCode: "lease_superseded",
  });
  expect(seen.series[0]).toContain('reason="lease_superseded"');
});

test("a box that starts reports nothing", async () => {
  const seen = await observe(async (join) => {
    expect(await join(Promise.resolve("box"))).toBe("box");
  });
  expect(seen).toMatchObject({ series: [], logged: [] });
  expect(seen.calls).toEqual({ ready: ["box"], retryable: 0, disposed: [] });
});

test("a box that arrives after the turn ended is disposed of once and never used", async () => {
  const seen = await observe(async (join) => {
    const turn = new AbortController();
    const start = Promise.withResolvers<string>();
    const joined = join(start.promise, turn.signal);
    turn.abort();
    await joined.catch(() => {});
    start.resolve("late box");
  });
  expect(seen.calls).toEqual({ ready: [], retryable: 0, disposed: ["late box"] });
  expect(seen.series).toHaveLength(1);
  expect(seen.series[0]).toContain('reason="cancelled"');
});

test("a box that is ready in the instant the turn ends is not put to use", async () => {
  const seen = await observe(async (join) => {
    const turn = new AbortController();
    const joined = join(Promise.resolve("box"), turn.signal);
    await Promise.resolve();
    await Promise.resolve();
    turn.abort();
    await joined.catch(() => {});
  });
  expect(seen.calls.ready).toEqual([]);
});

test("a broken metrics registry or logger never reaches the turn", async () => {
  const failure = new SandboxProvisionStageError("create", new Error("x"));
  const seen = await observe(
    async (join) => {
      await expect(join(Promise.reject(failure))).rejects.toBe(failure);
    },
    (observability) => {
      observability.warn = () => {
        throw new Error("logger down");
      };
    },
  );
  // Counted before the logger failed, and not counted again.
  expect(seen.series[0]).toEndWith(" 1");
});
