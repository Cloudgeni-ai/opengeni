import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { parseAllDocuments } from "yaml";

// <component>.podLabels: extra labels on each Deployment's pods (for example
// AKS workload identity's azure.workload.identity/use), never on its selector.
const chart = resolve(import.meta.dir, "..");
const helm = Bun.which("helm");
type Deployment = {
  kind: string;
  metadata: { labels: Record<string, string> };
  spec: {
    selector: { matchLabels: Record<string, string> };
    template: { metadata: { labels: Record<string, string> } };
  };
};

async function render(values: Record<string, unknown>): Promise<Map<string, Deployment>> {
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
      .map((document) => document.toJS() as Deployment)
      .filter((manifest) => manifest?.kind === "Deployment")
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

// Each values key and the Deployments whose pods it labels.
const owners: Record<string, string[]> = {
  api: ["api"],
  worker: ["worker-control", "worker-turns"],
  web: ["web"],
  relay: ["relay"],
  artifactMaterializer: ["artifact-materializer"],
  artifactOutboxDispatcher: ["artifact-outbox-dispatcher"],
  computeControl: ["compute-control"],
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
    const deployments = await render(values);
    for (const [key, components] of Object.entries(owners)) {
      for (const component of components) {
        const deployment = deployments.get(component);
        expect(deployment, component).toBeDefined();
        expect(deployment!.spec.template.metadata.labels).toMatchObject({
          [label]: "true",
          owner: key,
        });
        expect(deployment!.spec.selector.matchLabels[label]).toBeUndefined();
      }
    }
  });

  test("adds nothing by default", async () => {
    const deployments = await render({
      postgres: { enabled: true },
      computeControl,
    });
    expect(deployments.size).toBeGreaterThan(0);
    for (const deployment of deployments.values()) {
      expect(
        deployment.spec.template.metadata.labels["azure.workload.identity/use"],
      ).toBeUndefined();
      expect(deployment.spec.template.metadata.labels.owner).toBeUndefined();
    }
  });
});
