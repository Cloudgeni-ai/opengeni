import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

type Container = { name: string; resources?: { requests?: { cpu?: string; memory?: string } } };
type Manifest = {
  kind: string;
  metadata: { name: string };
  spec?: { replicas?: number; template?: { spec?: { containers?: Container[] } } };
};

const chart = resolve(import.meta.dir, "..");

async function render(args: string[]): Promise<Manifest[]> {
  const helm = Bun.which("helm");
  if (!helm) throw new Error("helm is required for chart render tests");
  const process = Bun.spawn([helm, "template", "profile-test", chart, ...args], {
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

function millicores(value: string): number {
  return value.endsWith("m") ? Number(value.slice(0, -1)) : Number(value) * 1000;
}

function mebibytes(value: string): number {
  if (value.endsWith("Gi")) return Number(value.slice(0, -2)) * 1024;
  if (value.endsWith("Mi")) return Number(value.slice(0, -2));
  throw new Error(`unexpected memory quantity ${value}`);
}

function footprint(manifests: Manifest[]) {
  const deployments = manifests.filter((m) => m.kind === "Deployment");
  let pods = 0;
  let cpu = 0;
  let memory = 0;
  const replicas: Record<string, number | undefined> = {};
  for (const deployment of deployments) {
    const count = deployment.spec?.replicas ?? 1;
    replicas[deployment.metadata.name] = deployment.spec?.replicas;
    pods += count;
    for (const container of deployment.spec?.template?.spec?.containers ?? []) {
      const requests = container.resources?.requests;
      if (!requests?.cpu || !requests.memory) {
        throw new Error(`${deployment.metadata.name}/${container.name} has no requests`);
      }
      cpu += count * millicores(requests.cpu);
      memory += count * mebibytes(requests.memory);
    }
  }
  return { pods, cpu, memory, replicas };
}

const kinds = (manifests: Manifest[], kind: string) =>
  manifests.filter((m) => m.kind === kind).map((m) => m.metadata.name);

describe("install profiles", () => {
  test("chart defaults stay highly available", async () => {
    const manifests = await render([]);
    const { pods, cpu, memory, replicas } = footprint(manifests);
    expect(replicas["profile-test-opengeni-api"]).toBe(2);
    expect(replicas["profile-test-opengeni-web"]).toBe(2);
    expect(replicas["profile-test-opengeni-worker-control"]).toBe(2);
    expect(replicas["profile-test-opengeni-worker-turns"]).toBe(4);
    expect(kinds(manifests, "PodDisruptionBudget").sort()).toEqual([
      "profile-test-opengeni-api",
      "profile-test-opengeni-web",
      "profile-test-opengeni-worker-control",
      "profile-test-opengeni-worker-turns",
    ]);
    expect({ pods, cpu, memory }).toEqual({ pods: 10, cpu: 3200, memory: 7680 });
  });

  test("values.small.yaml runs one small replica of each process", async () => {
    const manifests = await render(["-f", resolve(chart, "values.small.yaml")]);
    const { pods, cpu, memory, replicas } = footprint(manifests);
    for (const [name, count] of Object.entries(replicas)) {
      expect({ name, count }).toEqual({ name, count: 1 });
    }
    expect(kinds(manifests, "PodDisruptionBudget")).toEqual([]);
    expect(kinds(manifests, "HorizontalPodAutoscaler")).toEqual([]);
    expect({ pods, cpu, memory }).toEqual({ pods: 4, cpu: 500, memory: 1792 });
  });

  test("the small profile keeps working when the relay is enabled", async () => {
    const manifests = await render([
      "-f",
      resolve(chart, "values.small.yaml"),
      "--set",
      "relay.enabled=true",
    ]);
    const { replicas } = footprint(manifests);
    expect(replicas["profile-test-opengeni-relay"]).toBe(1);
    expect(kinds(manifests, "PodDisruptionBudget")).toEqual([]);
  });
});
