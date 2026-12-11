import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

type EnvVar = { name: string; value?: string; valueFrom?: { fieldRef?: { fieldPath?: string } } };
type Manifest = {
  kind: string;
  metadata: { name: string };
  data?: Record<string, string>;
  spec?: { template?: { spec?: { containers?: { name: string; env?: EnvVar[] }[] } } };
};

const chart = resolve(import.meta.dir, "..");

async function render(args: string[]): Promise<Manifest[]> {
  const helm = Bun.which("helm");
  if (!helm) throw new Error("helm is required for chart render tests");
  const child = Bun.spawn([helm, "template", "local-models", chart, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`helm template failed: ${stderr}`);
  return stdout
    .split(/^---\s*$/mu)
    .map((document) => document.trim())
    .filter(Boolean)
    .map((document) => Bun.YAML.parse(document) as Manifest)
    .filter((manifest) => manifest && typeof manifest.kind === "string");
}

/** What a model endpoint at localhost reaches in each Opengeni process that calls models. */
function modelEndpointSetup(manifests: Manifest[]) {
  const config = manifests.find(
    (m) => m.kind === "ConfigMap" && m.metadata.name === "local-models-opengeni-config",
  );
  const localhost: Record<string, string | undefined> = {};
  for (const name of ["api", "worker-control", "worker-turns"]) {
    const deployment = manifests.find(
      (m) => m.kind === "Deployment" && m.metadata.name === `local-models-opengeni-${name}`,
    );
    expect(deployment).toBeDefined();
    const env = deployment!.spec!.template!.spec!.containers![0]!.env ?? [];
    localhost[name] = env.find(
      (entry) => entry.name === "OPENGENI_MODEL_ENDPOINTS_LOCALHOST_ADDRESS",
    )?.valueFrom?.fieldRef?.fieldPath;
  }
  return {
    allowPrivate: config?.data?.OPENGENI_MODEL_ENDPOINTS_ALLOW_PRIVATE_NETWORK_TARGETS,
    localhost,
  };
}

describe("a model server on the same machine", () => {
  test("the single-machine profile accepts local model endpoints and reaches localhost on the node", async () => {
    expect(
      modelEndpointSetup(await render(["-f", resolve(chart, "values.single-node.example.yaml")])),
    ).toEqual({
      allowPrivate: "true",
      localhost: {
        api: "status.hostIP",
        "worker-control": "status.hostIP",
        "worker-turns": "status.hostIP",
      },
    });
  });

  test("the kind profile accepts local model endpoints but doesn't send localhost to its node container", async () => {
    expect(
      modelEndpointSetup(
        await render(["-f", resolve(chart, "values.local-kubernetes.example.yaml")]),
      ),
    ).toEqual({
      allowPrivate: "true",
      localhost: { api: undefined, "worker-control": undefined, "worker-turns": undefined },
    });
  });

  test("the chart defaults (hosted) keep model endpoints public-HTTPS-only", async () => {
    expect(modelEndpointSetup(await render([]))).toEqual({
      allowPrivate: undefined,
      localhost: { api: undefined, "worker-control": undefined, "worker-turns": undefined },
    });
  });
});
