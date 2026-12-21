import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

type Metric = { type: string; resource?: { name: string } };
type Manifest = {
  kind: string;
  metadata: { name: string };
  spec?: {
    replicas?: number;
    minReplicas?: number;
    maxReplicas?: number;
    scaleTargetRef?: { name: string };
    metrics?: Metric[];
    template?: {
      spec?: { containers?: { name: string; resources?: Record<string, unknown> }[] };
    };
  };
};

const chart = resolve(import.meta.dir, "..");
const pilot = resolve(chart, "values.aks-pilot.example.yaml");
const azure = resolve(chart, "values.azure-managed.example.yaml");

async function render(files: string[]): Promise<Manifest[]> {
  const helm = Bun.which("helm");
  if (!helm) throw new Error("helm is required for chart render tests");
  const args = files.flatMap((file) => ["-f", file]);
  const process = Bun.spawn([helm, "template", "pilot", chart, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  if (exitCode !== 0) throw new Error(`helm template failed: ${stderr}`);
  return stdout
    .split(/^---\s*$/mu)
    .map((document) => document.trim())
    .filter(Boolean)
    .map((document) => Bun.YAML.parse(document) as Manifest)
    .filter((manifest) => manifest && typeof manifest.kind === "string");
}

const autoscalers = (manifests: Manifest[]) =>
  Object.fromEntries(
    manifests
      .filter((m) => m.kind === "HorizontalPodAutoscaler")
      .map((m) => [
        m.spec?.scaleTargetRef?.name,
        {
          min: m.spec?.minReplicas,
          max: m.spec?.maxReplicas,
          metrics: (m.spec?.metrics ?? []).map((metric) =>
            metric.type === "Resource" ? metric.resource?.name : metric.type,
          ),
        },
      ]),
  );

describe("AKS pilot profile", () => {
  test("turns on plain resource HPAs with conservative bounds over the Azure example", async () => {
    const manifests = await render([azure, pilot]);
    expect(autoscalers(manifests)).toEqual({
      "pilot-opengeni-api": { min: 2, max: 4, metrics: ["cpu"] },
      "pilot-opengeni-web": { min: 2, max: 3, metrics: ["cpu"] },
      "pilot-opengeni-worker-control": { min: 2, max: 3, metrics: ["cpu"] },
      "pilot-opengeni-worker-turns": { min: 2, max: 6, metrics: ["cpu", "memory"] },
      "pilot-opengeni-relay": { min: 2, max: 4, metrics: ["cpu", "memory"] },
    });
    // The HPAs own the replica counts, and every container keeps requests and limits.
    for (const deployment of manifests.filter((m) => m.kind === "Deployment")) {
      if (autoscalers(manifests)[deployment.metadata.name]) {
        expect({ name: deployment.metadata.name, replicas: deployment.spec?.replicas }).toEqual({
          name: deployment.metadata.name,
          replicas: undefined,
        });
      }
      for (const container of deployment.spec?.template?.spec?.containers ?? []) {
        expect(Object.keys(container.resources ?? {}).sort()).toEqual(["limits", "requests"]);
      }
    }
  });

  // docs/aks.md and the pilot file's header quote these numbers; keep them in step.
  test("matches the per-pod sizes and request totals quoted in docs/aks.md", async () => {
    const manifests = await render([azure, pilot]);
    const hpas = autoscalers(manifests);
    const millicores = (value: string) =>
      value.endsWith("m") ? Number(value.slice(0, -1)) : Number(value) * 1000;
    const mebibytes = (value: string) =>
      value.endsWith("Gi") ? Number(value.slice(0, -2)) * 1024 : Number(value.slice(0, -2));
    const sizes: Record<string, unknown> = {};
    const totals = { minCpu: 0, minMemory: 0, maxCpu: 0, maxMemory: 0 };
    for (const deployment of manifests.filter((m) => m.kind === "Deployment")) {
      const hpa = hpas[deployment.metadata.name];
      const min = hpa?.min ?? deployment.spec?.replicas ?? 1;
      const max = hpa?.max ?? deployment.spec?.replicas ?? 1;
      for (const container of deployment.spec?.template?.spec?.containers ?? []) {
        const resources = container.resources as {
          requests: Record<string, string>;
          limits: Record<string, string>;
        };
        sizes[deployment.metadata.name] = {
          requests: [resources.requests.cpu, resources.requests.memory],
          limits: [resources.limits.cpu, resources.limits.memory],
        };
        totals.minCpu += min * millicores(resources.requests.cpu);
        totals.minMemory += min * mebibytes(resources.requests.memory);
        totals.maxCpu += max * millicores(resources.requests.cpu);
        totals.maxMemory += max * mebibytes(resources.requests.memory);
      }
    }
    expect(sizes).toMatchObject({
      "pilot-opengeni-api": { requests: ["250m", "1Gi"], limits: ["1", "2Gi"] },
      "pilot-opengeni-web": { requests: ["100m", "256Mi"], limits: ["500m", "512Mi"] },
      "pilot-opengeni-worker-control": { requests: ["250m", "512Mi"], limits: ["4", "2Gi"] },
      "pilot-opengeni-worker-turns": { requests: ["500m", "1536Mi"], limits: ["2", "4Gi"] },
      "pilot-opengeni-relay": { requests: ["100m", "128Mi"], limits: ["1", "512Mi"] },
    });
    // About 2.5 CPU and 7 GiB at the minimums, about 5.6 CPU and 16 GiB at the maximums.
    expect(totals).toEqual({
      minCpu: 2500,
      minMemory: 7 * 1024,
      maxCpu: 5550,
      maxMemory: 16 * 1024,
    });
  });

  test("enables nothing that needs a custom metrics adapter", async () => {
    const manifests = await render([azure, pilot]);
    const kinds = new Set(
      manifests
        .filter((m) => m.kind === "HorizontalPodAutoscaler")
        .flatMap((m) => (m.spec?.metrics ?? []).map((metric) => metric.type)),
    );
    expect([...kinds]).toEqual(["Resource"]);
    expect(manifests.some((m) => m.metadata.name.includes("worker-scaler"))).toBe(false);
  });

  test("renders on its own and over the other base profiles", async () => {
    for (const files of [
      [pilot],
      [resolve(chart, "values.small.yaml"), pilot],
      [resolve(chart, "values.single-node.example.yaml"), pilot],
    ]) {
      const manifests = await render(files);
      expect(autoscalers(manifests)["pilot-opengeni-worker-turns"]).toEqual({
        min: 2,
        max: 6,
        metrics: ["cpu", "memory"],
      });
    }
  });
});
