import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseAllDocuments } from "yaml";

const chart = resolve(import.meta.dir, "..");
const helm = Bun.which("helm");
type Volume = { name: string; [key: string]: unknown };
type Pod = {
  volumes?: Volume[];
  initContainers?: Array<{ name: string; volumeMounts?: Volume[] }>;
  containers: Array<{ name: string; volumeMounts?: Volume[] }>;
};
type Deployment = {
  kind: string;
  metadata: { labels: Record<string, string> };
  spec: { template: { spec: Pod } };
};

async function render(values: Record<string, unknown> = {}): Promise<Map<string, Pod>> {
  if (!helm) throw new Error("helm is required for extra-volume render tests");
  const process = Bun.spawn([helm, "template", "mount-test", chart, "-f", "-"], {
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
      .map((document) => {
        expect(document.errors).toEqual([]);
        return document.toJS() as Deployment;
      })
      .filter((manifest) => ["Deployment", "StatefulSet"].includes(manifest?.kind))
      .map((manifest) => [
        manifest.metadata.labels["app.kubernetes.io/component"],
        manifest.spec.template.spec,
      ]),
  );
}

function hooks(name: string) {
  return {
    extraVolumes: [
      { name, secret: { secretName: `${name}-secret`, defaultMode: 288 } },
      { name: `${name}-ca`, configMap: { name: `${name}-ca` } },
    ],
    extraVolumeMounts: [
      { name, mountPath: `/etc/telemetry/${name}`, readOnly: true },
      {
        name: `${name}-ca`,
        mountPath: `/etc/telemetry/${name}/ca.crt`,
        subPath: "ca.crt",
        readOnly: true,
      },
    ],
  };
}

describe("additive workload volume hooks", () => {
  test("all eight public hooks have empty defaults", async () => {
    const values = Bun.YAML.parse(await readFile(resolve(chart, "values.yaml"), "utf8")) as {
      api: ReturnType<typeof hooks>;
      worker: ReturnType<typeof hooks>;
      observability: { collector: ReturnType<typeof hooks> };
      postgres: ReturnType<typeof hooks>;
    };
    for (const workload of [
      values.api,
      values.worker,
      values.observability.collector,
      values.postgres,
    ]) {
      expect(workload.extraVolumes).toEqual([]);
      expect(workload.extraVolumeMounts).toEqual([]);
    }
  });

  test.skipIf(!helm)("empty hooks omit unused keys and preserve the collector config", async () => {
    const pods = await render({ observability: { collector: { enabled: true } } });
    for (const component of ["api", "worker-turns"]) {
      const pod = pods.get(component)!;
      expect(pod).toBeDefined();
      expect(pod.volumes).toBeUndefined();
      expect(pod.containers[0]!.volumeMounts).toBeUndefined();
    }
    // The control worker's only built-in volume is its speaker models cache.
    const control = pods.get("worker-control")!;
    expect(control.volumes).toEqual([
      { name: "speaker-models-cache", emptyDir: { sizeLimit: "2Gi" } },
    ]);
    expect(control.containers[0]!.volumeMounts).toEqual([
      { name: "speaker-models-cache", mountPath: "/var/cache/opengeni/speaker-models" },
    ]);
    const collector = pods.get("otel-collector")!;
    expect(collector.volumes).toEqual([
      { name: "config", configMap: { name: "mount-test-opengeni-otel-collector" } },
    ]);
    expect(collector.containers[0]!.volumeMounts).toEqual([
      { name: "config", mountPath: "/conf", readOnly: true },
    ]);
    expect((await render()).has("otel-collector")).toBe(false);
  });

  test.skipIf(!helm)("renders scoped TLS mounts additively", async () => {
    const api = hooks("api-tls");
    const worker = hooks("worker-tls");
    const collector = hooks("collector-tls");
    const pods = await render({
      api,
      worker,
      config: { OPENGENI_SANDBOX_BACKEND: "none" },
      observability: { collector: { enabled: true, ...collector } },
    });
    for (const [component, expected] of [
      ["api", api],
      ["worker-control", worker],
      ["worker-turns", worker],
      ["otel-collector", collector],
    ] as const) {
      const pod = pods.get(component)!;
      expect(pod).toBeDefined();
      // Built-in volumes come first: the collector's config, and the control
      // worker's speaker models cache.
      const builtin = component === "otel-collector" ? 1 : component === "worker-control" ? 1 : 0;
      expect(pod.volumes!.slice(builtin)).toEqual(expected.extraVolumes);
      expect(pod.containers[0]!.volumeMounts!.slice(builtin)).toEqual(expected.extraVolumeMounts);
    }
    expect(pods.get("otel-collector")!.volumes![0]).toMatchObject({
      name: "config",
      configMap: { name: "mount-test-opengeni-otel-collector" },
    });
    expect(pods.get("otel-collector")!.containers[0]!.volumeMounts![0]).toEqual({
      name: "config",
      mountPath: "/conf",
      readOnly: true,
    });
    // Hooks are workload-local; unrelated deployments never inherit TLS Secrets.
    for (const [component, pod] of pods) {
      if (["api", "worker-control", "worker-turns", "otel-collector"].includes(component)) continue;
      expect(JSON.stringify(pod)).not.toContain("-tls");
    }
  });

  test.skipIf(!helm)("gives PostgreSQL and its upgrade step a second disk", async () => {
    const before = (await render({ postgres: { enabled: true } })).get("postgres")!;
    const disk = {
      name: "fast-disk",
      hostPath: { path: "/mnt/fast-disk/postgres", type: "Directory" },
    };
    const mount = { name: "fast-disk", mountPath: "/mnt/fast-disk/postgres" };
    const after = (
      await render({
        postgres: { enabled: true, extraVolumes: [disk], extraVolumeMounts: [mount] },
      })
    ).get("postgres")!;
    expect(after.volumes).toEqual([...before.volumes!, disk]);
    const server = (pod: Pod) => pod.containers.find(({ name }) => name === "postgres")!;
    const upgrade = (pod: Pod) =>
      pod.initContainers!.find(({ name }) => name === "postgres-data-version")!;
    for (const container of [server, upgrade])
      expect(container(after).volumeMounts).toEqual([...container(before).volumeMounts!, mount]);
  });
});
