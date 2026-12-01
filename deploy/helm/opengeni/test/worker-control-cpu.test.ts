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

describe("control worker CPU", () => {
  test("the aligner gets four CPUs to burst into while the request stays small", async () => {
    const values = Bun.YAML.parse(
      await Bun.file(resolve(import.meta.dir, "../values.yaml")).text(),
    ) as { worker: { control: { resources: ControlResources } } };
    const resources = values.worker.control.resources;
    expect(cpus(resources.limits.cpu)).toBeGreaterThanOrEqual(4);
    expect(cpus(resources.requests.cpu)).toBeLessThanOrEqual(0.25);
  });
});
