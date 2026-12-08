import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { parseAllDocuments } from "yaml";

// <component>.podLabels: extra labels on each Deployment's and CronJob's pods
// (for example AKS workload identity's azure.workload.identity/use), never on
// a selector.
const chart = resolve(import.meta.dir, "..");
const helm = Bun.which("helm");
type PodTemplate = { metadata: { labels: Record<string, string> } };
type Workload = {
  kind: string;
  metadata: { labels: Record<string, string> };
  spec: {
    selector?: { matchLabels: Record<string, string> };
    template?: PodTemplate;
    jobTemplate?: { spec: { template: PodTemplate } };
  };
};

const podLabels = (workload: Workload) =>
  (workload.spec.template ?? workload.spec.jobTemplate!.spec.template).metadata.labels;

async function render(values: Record<string, unknown>): Promise<Map<string, Workload>> {
  if (!helm) throw new Error("helm is required for pod label render tests");
  const process = Bun.spawn([helm, "template", "labels-test", chart, "-f", "-"], {
    stdin: new Blob([JSON.stringify(values)]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  if (exitCode !== 0) throw new Error(`helm template failed: ${stderr}`);
  return new Map(
    parseAllDocuments(stdout, { version: "1.1" })
      .map((document) => document.toJS() as Workload)
      .filter((manifest) => manifest?.kind === "Deployment" || manifest?.kind === "CronJob")
      .map((manifest) => [manifest.metadata.labels["app.kubernetes.io/component"]!, manifest]),
  );
}

const computeControl = {
  enabled: true,
  image: { tag: "sha-0123456789abcdef0123456789abcdef01234567" },
  database: { existingSecret: "compute-db" },
  keys: { existingSecret: "compute-keys" },
  hostsTls: { secretName: "compute-hosts-tls" },
  hostUrl: "https://compute-control.example.com:8443",
  archive: "az://example/archive",
  storedImages: { opengeni: "0123abcd" },
  imageSources: {
    opengeni: `registry.example/opengeni-sandbox@sha256:${"a".repeat(64)}`,
  },
};

// Each values key and the workloads whose pods it labels.
const owners: Record<string, string[]> = {
  api: ["api"],
  worker: ["worker-control", "worker-turns"],
  web: ["web"],
  relay: ["relay"],
  artifactMaterializer: ["artifact-materializer"],
  artifactOutboxDispatcher: ["artifact-outbox-dispatcher"],
  computeControl: ["compute-control", "compute-sweep"],
};

describe("podLabels", () => {
  test("labels only the pods of the component that sets them", async () => {
    const label = "azure.workload.identity/use";
    const values: Record<string, unknown> = {
      postgres: { enabled: true },
      relay: { enabled: true },
      artifactMaterializer: { enabled: true },
      artifactOutboxDispatcher: { enabled: true },
      computeControl,
    };
    for (const key of Object.keys(owners)) {
      values[key] = {
        ...(values[key] as object),
        podLabels: { [label]: "true", owner: key },
      };
    }
    const workloads = await render(values);
    for (const [key, components] of Object.entries(owners)) {
      for (const component of components) {
        const workload = workloads.get(component);
        expect(workload, component).toBeDefined();
        expect(podLabels(workload!)).toMatchObject({
          [label]: "true",
          owner: key,
        });
        expect(workload!.spec.selector?.matchLabels[label]).toBeUndefined();
      }
    }
  });

  test("adds nothing by default", async () => {
    const workloads = await render({
      postgres: { enabled: true },
      computeControl,
    });
    expect(workloads.has("compute-sweep")).toBe(true);
    for (const workload of workloads.values()) {
      expect(podLabels(workload)["azure.workload.identity/use"]).toBeUndefined();
      expect(podLabels(workload).owner).toBeUndefined();
    }
  });

  test("refuses a key the chart sets on its pods", async () => {
    for (const key of ["app.kubernetes.io/component", "opengeni.ai/worker-role"]) {
      await expect(
        render({ postgres: { enabled: true }, worker: { podLabels: { [key]: "x" } } }),
      ).rejects.toThrow(`podLabels must not set ${key}`);
    }
  });
});
