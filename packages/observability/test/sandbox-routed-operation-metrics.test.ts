import { expect, test } from "bun:test";
import { sandboxRoutedOperationMetricObserver } from "../src";

test("a routed operation's named phases, the rest and the whole are observed by backend, op and outcome", () => {
  const observed: Array<{ labels: Record<string, string>; value: number }> = [];
  const observe = sandboxRoutedOperationMetricObserver({
    observeHistogram: (input) =>
      observed.push({ labels: input.labels as Record<string, string>, value: input.value }),
  });
  observe({
    op: "execCommand",
    outcome: "completed",
    backend: "modal",
    durationMs: 500,
    phases: {
      resolution: { durationMs: 20 },
      mutationAdmission: { durationMs: 60 },
      providerOperation: { durationMs: 300 },
      mutationSettlement: { durationMs: 70 },
    },
  });
  observe({
    op: "editor.updateFile",
    outcome: "failed",
    backend: "selfhosted",
    durationMs: 10,
    phases: {},
  });
  observe({
    op: "someNewOp",
    outcome: "odd",
    backend: "someNewBackend",
    durationMs: 1,
    phases: {},
  });
  observe({ op: "writeStdin", outcome: "completed", durationMs: 2, phases: {} });
  observe({ op: "execCommand", outcome: "completed", durationMs: Number.NaN, phases: {} });

  const exec = Object.fromEntries(
    observed
      .filter((entry) => entry.labels.op === "execCommand")
      .map((entry) => [entry.labels.phase, entry.value]),
  );
  expect(exec).toEqual({
    route: 0.02,
    admission: 0.06,
    provider: 0.3,
    settlement: 0.07,
    other: 0.05,
    total: 0.5,
  });
  expect(observed.find((entry) => entry.labels.op === "execCommand")?.labels).toMatchObject({
    backend: "modal",
    outcome: "completed",
  });
  // The provider-only metric's operation names, so the two join.
  expect(
    observed
      .filter((entry) => entry.labels.op === "editor.updateFile")
      .map((entry) => [entry.labels.backend, entry.labels.outcome, entry.labels.phase]),
  ).toEqual([
    ["selfhosted", "failed", "other"],
    ["selfhosted", "failed", "total"],
  ]);
  // Unknown operations, backends and outcomes collapse; no raw value becomes a label.
  const unknown = observed.filter((entry) => entry.labels.op === "unknown");
  expect(unknown.map((entry) => [entry.labels.backend, entry.labels.outcome])).toEqual([
    ["unknown", "failed"],
    ["unknown", "failed"],
  ]);
  expect(observed.find((entry) => entry.labels.op === "writeStdin")?.labels.backend).toBe(
    "unknown",
  );
});
