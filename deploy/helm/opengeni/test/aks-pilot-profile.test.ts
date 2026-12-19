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
