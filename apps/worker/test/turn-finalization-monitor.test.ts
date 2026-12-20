import { describe, expect, spyOn, test } from "bun:test";
import { createObservability, turnExecutionTelemetryKey } from "@opengeni/observability";
import type { TurnHeartbeatDetails } from "../src/op-journal";
import { startTurnFinalizationMonitor } from "../src/activities/agent-turn/finalization-monitor";

function sample(metrics: string, name: string, stage: string): number {
  const line = metrics
    .split("\n")
    .find((entry) => entry.startsWith(`${name}{`) && entry.includes(`stage="${stage}"`));
  return Number(line?.split(" ").at(-1));
}

function observability() {
  return createObservability(
    {
      serviceName: "opengeni",
      environment: "test",
      deploymentRevision: "test",
      observabilityStructuredLogs: true,
      observabilityMetricsEnabled: true,
      observabilityOtlpEndpoint: undefined,
      observabilityOtlpHeaders: undefined,
    },
    { component: "worker-turn" },
  );
}

describe("turn finalization diagnostics", () => {
  test("counts concurrent cleanup stages and preserves exact heartbeat acknowledgements", async () => {
    const obs = observability();
    const details: TurnHeartbeatDetails = {
      sessionId: "private-session",
      opAcks: { exact_op: "17" },
    };
    const heartbeats: unknown[] = [];
    const first = startTurnFinalizationMonitor({
      observability: obs,
      details,
      heartbeat: (x) => heartbeats.push(structuredClone(x)),
      requestWorkerDrain() {},
    });
    const second = startTurnFinalizationMonitor({
      observability: obs,
      details: { opAcks: {} },
      heartbeat() {},
      requestWorkerDrain() {},
    });
    try {
      first.enter("tool_writers");
      second.enter("tool_writers");
      expect(
        sample(
          await obs.prometheusMetrics(),
          "opengeni_turn_finalization_inflight",
          "tool_writers",
        ),
      ).toBe(2);
      first.enter("workspace_snapshot");
      const metrics = await obs.prometheusMetrics();
      expect(sample(metrics, "opengeni_turn_finalization_inflight", "tool_writers")).toBe(1);
      expect(sample(metrics, "opengeni_turn_finalization_inflight", "workspace_snapshot")).toBe(1);
      expect(metrics).not.toContain("private-session");
      expect(heartbeats.at(-1)).toMatchObject({
        phase: "finalizing",
        finalizationStage: "workspace_snapshot",
        opAcks: { exact_op: "17" },
      });
    } finally {
      first.stop();
      second.stop();
      first.stop();
    }
    expect(
      sample(
        await obs.prometheusMetrics(),
        "opengeni_turn_finalization_inflight",
        "workspace_snapshot",
      ),
    ).toBe(0);
    expect(
      sample(await obs.prometheusMetrics(), "opengeni_turn_finalization_inflight", "tool_writers"),
    ).toBe(0);
  });

  test("retains a readable bounded cause through the real public telemetry filter", async () => {
    const logs: string[] = [];
    const execution = {
      workspaceId: "private-workspace",
      sessionId: "private-session",
      attemptId: "private-attempt",
    };
    const correlationId = turnExecutionTelemetryKey(
      execution.workspaceId,
      execution.sessionId,
      execution.attemptId,
    );
    const output = spyOn(console, "error").mockImplementation((...args) =>
      logs.push(args.join(" ")),
    );
    const warnings: string[] = [];
    const warning = spyOn(console, "warn").mockImplementation((...args) =>
      warnings.push(args.join(" ")),
    );
    const obs = observability();
    let drains = 0;
    const monitor = startTurnFinalizationMonitor({
      observability: obs,
      details: { opAcks: {} },
      heartbeat() {},
      timeoutMs: 10,
      slowAfterMs: 1,
      execution,
      outstandingWriters: () => [{ kind: "shell_session", count: 1 }],
      requestWorkerDrain() {
        drains++;
      },
    });
    try {
      monitor.enter("tool_writers");
      await Bun.sleep(15);
      expect(drains).toBe(1);
      expect(logs.join("\n")).toContain('"reason":"tool_writers"');
      expect(logs.join("\n")).toContain('"writerKinds":"shell_session"');
      expect(warnings.join("\n")).toContain('"writerKinds":"shell_session"');
      expect(logs.join("\n")).toContain('"registered":1');
      expect(logs.join("\n")).toContain('"surface":"turn_finalization"');
      expect(logs.join("\n")).toContain(`"correlationId":"${correlationId}"`);
      expect(warnings.join("\n")).toContain(`"correlationId":"${correlationId}"`);
      for (const identity of Object.values(execution)) {
        expect(logs.join("\n")).not.toContain(identity);
        expect(warnings.join("\n")).not.toContain(identity);
        expect(await obs.prometheusMetrics()).not.toContain(identity);
      }
      expect(await obs.prometheusMetrics()).not.toContain(correlationId);
      expect(
        sample(
          await obs.prometheusMetrics(),
          "opengeni_turn_finalization_slow_total",
          "tool_writers",
        ),
      ).toBe(1);
    } finally {
      monitor.stop();
      output.mockRestore();
      warning.mockRestore();
    }
  });

  test("correlation diagnostics cannot disable physical containment", async () => {
    const output = spyOn(console, "error").mockImplementation(() => {});
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    let drains = 0;
    const monitor = startTurnFinalizationMonitor({
      observability: observability(),
      details: { opAcks: {} },
      heartbeat() {},
      execution: {
        get workspaceId(): string {
          throw new Error("diagnostic identity unavailable");
        },
        sessionId: "private-session",
        attemptId: "private-attempt",
      },
      timeoutMs: 10,
      slowAfterMs: 1,
      requestWorkerDrain() {
        drains++;
      },
    });
    try {
      monitor.enter("tool_writers");
      await Bun.sleep(15);
      expect(drains).toBe(1);
    } finally {
      monitor.stop();
      output.mockRestore();
      warning.mockRestore();
    }
  });

  test("only the snapshot stage waits for actual tar progress, then contains a stalled stream", async () => {
    const output = spyOn(console, "error").mockImplementation(() => {});
    let drains = 0;
    let moving = true;
    const startedAt = performance.now();
    let lastWriteAt = startedAt;
    const monitor = startTurnFinalizationMonitor({
      observability: observability(),
      details: { opAcks: {} },
      heartbeat() {},
      timeoutMs: 15,
      snapshotProgress() {
        if (moving) lastWriteAt = performance.now();
        return { startedAt, lastWriteAt };
      },
      requestWorkerDrain() {
        drains++;
      },
    });
    try {
      monitor.enter("workspace_snapshot");
      await Bun.sleep(50);
      expect(lastWriteAt).toBeGreaterThan(startedAt);
      expect(drains).toBe(0);
      moving = false;
      await Bun.sleep(40);
      expect(drains).toBe(1);
      moving = true;
      monitor.enter("tool_writers");
      await Bun.sleep(40);
      expect(drains).toBe(2);
    } finally {
      monitor.stop();
      output.mockRestore();
    }
  });

  test("a contained stage holds the host containment until the finalizer moves on", async () => {
    const output = spyOn(console, "error").mockImplementation(() => {});
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    let held = 0;
    const monitor = startTurnFinalizationMonitor({
      observability: observability(),
      details: { opAcks: {} },
      heartbeat() {},
      timeoutMs: 10,
      slowAfterMs: 1,
      requestWorkerDrain() {
        held++;
        return () => {
          held--;
        };
      },
    });
    try {
      monitor.enter("tool_writers");
      await Bun.sleep(20);
      expect(held).toBe(1);
      // The stalled stage recovered: its hold is released, and the next stage
      // only holds again if it stalls in turn.
      monitor.enter("workspace_snapshot");
      expect(held).toBe(0);
      await Bun.sleep(20);
      expect(held).toBe(1);
      monitor.stop();
      expect(held).toBe(0);
    } finally {
      monitor.stop();
      output.mockRestore();
      warning.mockRestore();
    }
  });

  // Staging, 2026-12-19: one turn's quiescence receipt waited on a saturated
  // database for five minutes and its containment drained 22 healthy turns.
  test("a stalled receipt releases only its attempt and contains the worker only if still stuck", async () => {
    const logs: string[] = [];
    const output = spyOn(console, "error").mockImplementation((...args) =>
      logs.push(args.join(" ")),
    );
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    let drains = 0;
    let releases = 0;
    const heartbeats: unknown[] = [];
    const monitor = startTurnFinalizationMonitor({
      observability: observability(),
      details: { opAcks: {} },
      heartbeat: (details) => heartbeats.push(structuredClone(details)),
      timeoutMs: 20,
      slowAfterMs: 1,
      requestWorkerDrain() {
        drains++;
      },
      releaseAttempt() {
        releases++;
      },
    });
    try {
      monitor.enter("quiescence_receipt");
      await Bun.sleep(30);
      expect({ releases, drains, released: monitor.released }).toEqual({
        releases: 1,
        drains: 0,
        released: true,
      });
      expect(logs.join("\n")).toContain('"outcome":"released"');
      expect(logs.join("\n")).not.toContain('"outcome":"containment"');
      // Still stuck a deadline later: the backstop contains the worker.
      await Bun.sleep(30);
      expect({ releases, drains }).toEqual({ releases: 1, drains: 1 });
      expect(logs.join("\n")).toContain('"outcome":"containment"');
      // A released attempt never heartbeats again, nor is released twice.
      const sent = heartbeats.length;
      monitor.enter("event_flush");
      monitor.enter("quiescence_receipt");
      await Bun.sleep(30);
      expect(heartbeats.length).toBe(sent);
      expect(releases).toBe(1);
    } finally {
      monitor.stop();
      output.mockRestore();
      warning.mockRestore();
    }
  });

  test("a stage that may still write physically contains the worker without releasing", async () => {
    const output = spyOn(console, "error").mockImplementation(() => {});
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    for (const stage of ["tool_writers", "credential_renewals", "credential_cleanup"] as const) {
      let drains = 0;
      let releases = 0;
      const monitor = startTurnFinalizationMonitor({
        observability: observability(),
        details: { opAcks: {} },
        heartbeat() {},
        timeoutMs: 10,
        slowAfterMs: 1,
        requestWorkerDrain() {
          drains++;
        },
        releaseAttempt() {
          releases++;
        },
      });
      try {
        monitor.enter(stage);
        await Bun.sleep(20);
        expect({ stage, drains, releases, released: monitor.released }).toEqual({
          stage,
          drains: 1,
          releases: 0,
          released: false,
        });
      } finally {
        monitor.stop();
      }
    }
    output.mockRestore();
    warning.mockRestore();
  });
});
