import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type Quantities = { cpu?: string; memory?: string };
type Container = { name: string; resources?: { requests?: Quantities; limits?: Quantities } };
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

const limits = (manifests: Manifest[]) =>
  Object.fromEntries(
    manifests
      .filter((m) => m.kind === "Deployment")
      .map((m) => [
        m.metadata.name,
        m.spec?.template?.spec?.containers?.map((c) => c.resources?.limits),
      ]),
  );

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
    // Only requests shrink: a lone replica keeps the defaults' burst room.
    expect(limits(manifests)).toEqual(limits(await render([])));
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

  test("the small profile runs one compute control replica when it is enabled", async () => {
    const computeControl = {
      enabled: true,
      image: { tag: "sha-0123456789abcdef0123456789abcdef01234567" },
      database: { existingSecret: "compute-db" },
      keys: { existingSecret: "compute-keys" },
      hostsTls: { secretName: "compute-hosts-tls" },
      hostUrl: "https://compute-control.example.com:8443",
      archive: "gs://example-archive/archive",
      storedImages: { opengeni: "0123abcd" },
      imageSources: { opengeni: `registry.example/opengeni-sandbox@sha256:${"a".repeat(64)}` },
    };
    const root = await mkdtemp(join(tmpdir(), "opengeni-small-profile-"));
    const valuesPath = join(root, "values.json");
    await Bun.write(valuesPath, JSON.stringify({ postgres: { enabled: true }, computeControl }));
    try {
      const name = "profile-test-opengeni-compute-control";
      const defaults = await render(["-f", valuesPath]);
      const small = await render(["-f", resolve(chart, "values.small.yaml"), "-f", valuesPath]);
      expect(footprint(defaults).replicas[name]).toBe(2);
      expect(footprint(small).replicas[name]).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("the guides send one-machine trials to the uncapped single-node profile", async () => {
    // Measured on a 4 CPU / 8 GB node: the single-node and small profiles run
    // eight agent turns at once alike, but only single-node leaves pods
    // uncapped, so a one-machine trial can't hit a per-pod limit.
    const guide = await Bun.file(resolve(chart, "../../../docs-site/guides/self-host.mdx")).text();
    const oneMachine = guide.match(/^To run Opengeni on one machine[^\n]*$/mu)?.[0] ?? "";
    expect(oneMachine).toContain("self-hosting.md");
    expect(oneMachine).not.toContain("values.small.yaml");
    // The self-hosting guide layers the self-host profile on single-node.
    const selfHosting = await Bun.file(resolve(chart, "../../../docs/self-hosting.md")).text();
    expect(selfHosting).toContain("values.single-node.example.yaml");
    expect(selfHosting).not.toMatch(/-f [^\n]*values\.small\.yaml/u);
    const small = guide.match(/^[^\n]*use the small profile[^\n]*$/mu)?.[0] ?? "";
    expect(small).not.toMatch(/trial/iu);
    for (const path of ["README.md", "values.small.yaml"]) {
      const text = (await Bun.file(resolve(chart, path)).text()).replaceAll(/\s+/gu, " ");
      expect(text).not.toMatch(/trial (or small team|cluster)/iu);
      expect(text).toContain("values.single-node.example.yaml");
    }
  });
});
