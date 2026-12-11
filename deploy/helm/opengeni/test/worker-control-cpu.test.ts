import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

// The control worker runs the meeting word aligner, which uses as many
// threads as its CPU limit allows. A limit of one CPU made an hour-long
// text-only meeting take about 40 minutes to align; four take about 13.

type ControlResources = {
  requests: { cpu: string; memory: string };
  limits: { cpu: string; memory: string };
};

function cpus(quantity: string): number {
  return quantity.endsWith("m") ? Number(quantity.slice(0, -1)) / 1000 : Number(quantity);
}

function mebibytes(quantity: string): number {
  if (quantity.endsWith("Gi")) return Number(quantity.slice(0, -2)) * 1024;
  if (quantity.endsWith("Mi")) return Number(quantity.slice(0, -2));
  throw new Error(`unexpected memory quantity ${quantity}`);
}

describe("control worker CPU", () => {
  test("the aligner gets four CPUs to burst into while the request stays small", async () => {
    const values = Bun.YAML.parse(
      await Bun.file(resolve(import.meta.dir, "../values.yaml")).text(),
    ) as { worker: { control: { resources: ControlResources } } };
    const resources = values.worker.control.resources;
    expect(cpus(resources.limits.cpu)).toBeGreaterThanOrEqual(4);
    expect(cpus(resources.requests.cpu)).toBeLessThanOrEqual(0.25);
  });

  test("the memory limit fits the aligner beside the worker in both profiles", async () => {
    const values = Bun.YAML.parse(
      await Bun.file(resolve(import.meta.dir, "../values.yaml")).text(),
    ) as { worker: { control: { resources: ControlResources } } };
    const small = Bun.YAML.parse(
      await Bun.file(resolve(import.meta.dir, "../values.small.yaml")).text(),
    ) as { worker: { control: { resources: { limits?: unknown } } } };
    // The worker keeps 640 MiB for itself and the loaded aligner peaks near
    // 900 MiB (apps/worker/src/activities/recording-memory.ts).
    expect(mebibytes(values.worker.control.resources.limits.memory)).toBeGreaterThanOrEqual(
      640 + 900,
    );
    // The small profile keeps the chart's limits.
    expect(small.worker.control.resources.limits).toBeUndefined();
  });
});
