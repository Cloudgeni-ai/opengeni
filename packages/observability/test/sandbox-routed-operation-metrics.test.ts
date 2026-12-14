import { expect, test } from "bun:test";
import { sandboxRoutedOperationMetricObserver } from "../src";

test("a routed operation's named phases, the rest and the whole are observed by op class", () => {
  const observed: Array<{ labels: Record<string, string>; value: number }> = [];
  const observe = sandboxRoutedOperationMetricObserver({
    observeHistogram: (input) =>
      observed.push({ labels: input.labels as Record<string, string>, value: input.value }),
  });
  observe({
    op: "execCommand",
    outcome: "completed",
    durationMs: 500,
    phases: {
      resolution: { durationMs: 20 },
      mutationAdmission: { durationMs: 60 },
      providerOperation: { durationMs: 300 },
      mutationSettlement: { durationMs: 70 },
    },
  });
  observe({ op: "editor.updateFile", outcome: "failed", durationMs: 10, phases: {} });
  observe({ op: "someNewOp", outcome: "completed", durationMs: 1, phases: {} });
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
  expect(
    observed.filter((entry) => entry.labels.op === "editor").map((e) => e.labels.phase),
  ).toEqual(["other", "total"]);
  // Unknown operations collapse; no raw op name becomes a label.
  expect(observed.some((entry) => entry.labels.op === "someNewOp")).toBe(false);
  expect(observed.filter((entry) => entry.labels.op === "other")).toHaveLength(2);
});
