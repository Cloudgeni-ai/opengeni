import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type Manifest = {
  kind: string;
  metadata: {
    name: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
  data?: Record<string, string>;
  spec?: any;
};

const chart = resolve(import.meta.dir, "..");
const singleNode = ["values.single-node.example.yaml"];
const postgresSingleNode = [...singleNode, "values.postgres-orchestrator.single-node.example.yaml"];
const postgresMultiNode = [
  "values.azure-managed.example.yaml",
  "values.postgres-orchestrator.multi-node.example.yaml",
];
const observedAutoscaling = {
  fullnameOverride: "fixture",
  worker: { turns: { autoscaling: { enabled: true, queueDemand: { enabled: true } } } },
  observability: { serviceMonitor: { enabled: true } },
};

async function helmTemplate(
  profiles: string[],
  values: object = {},
  extra: string[] = [],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const helm = Bun.which("helm");
  if (!helm) throw new Error("helm is required for chart render tests");
  const dir = await mkdtemp(join(tmpdir(), "opengeni-orchestrator-render-"));
  try {
    const valuesPath = join(dir, "values.json");
    await Bun.write(valuesPath, JSON.stringify(values));
    const child = Bun.spawn(
      [
        helm,
        "template",
        "orchestrator",
        chart,
        "--namespace",
        "opengeni",
        ...profiles.flatMap((profile) => ["-f", join(chart, profile)]),
        "-f",
        valuesPath,
        ...extra,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, stdout, stderr };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function render(profiles: string[], values: object = {}, extra: string[] = []) {
  const result = await helmTemplate(profiles, values, extra);
  if (result.code !== 0) throw new Error(`helm template failed: ${result.stderr}`);
  return result.stdout;
}

function manifests(rendered: string): Manifest[] {
  return rendered
    .split(/^---\s*$/mu)
    .map((document) => document.trim())
    .filter(Boolean)
    .map((document) => Bun.YAML.parse(document) as Manifest)
    .filter((manifest) => manifest && typeof manifest.kind === "string");
}

function configMaps(rendered: string): Manifest[] {
  return manifests(rendered).filter((manifest) => manifest.kind === "ConfigMap");
}

function runtimeConfig(rendered: string): Record<string, string> {
  const config = configMaps(rendered).find((manifest) =>
    manifest.metadata.name.endsWith("-config"),
  );
  if (!config?.data) throw new Error("runtime ConfigMap not rendered");
  return config.data;
}

function settingsSnapshots(rendered: string): Manifest[] {
  return configMaps(rendered).filter(
    (manifest) =>
      manifest.metadata.annotations?.["helm.sh/hook"] !== undefined &&
      manifest.data?.OPENGENI_API_PORT !== undefined,
  );
}

function temporalWorkloads(rendered: string): Manifest[] {
  return manifests(rendered).filter(
    (manifest) => manifest.metadata.labels?.["app.kubernetes.io/component"] === "temporal",
  );
}

/** Every Temporal setting a pod could receive: ConfigMaps and explicit env. */
function temporalSettings(rendered: string): string[] {
  const names = new Set<string>();
  for (const config of configMaps(rendered)) {
    for (const key of Object.keys(config.data ?? {})) {
      if (key.startsWith("OPENGENI_TEMPORAL_")) names.add(`${config.metadata.name}:${key}`);
    }
  }
  for (const match of rendered.matchAll(/name: (OPENGENI_TEMPORAL_[A-Z0-9_]+)/gu)) {
    names.add(`env:${match[1]}`);
  }
  return [...names].sort();
}

describe("orchestrator values", () => {
  test("default values render byte-identically with or without explicit defaults", async () => {
    for (const profiles of [[], singleNode, ["values.azure-managed.example.yaml"]]) {
      const implicit = await render(profiles);
      const explicit = await render(profiles, {
        orchestrator: { backend: "temporal", drain: "auto" },
      });
      expect(explicit).toBe(implicit);
      expect(implicit).not.toContain("OPENGENI_ORCHESTRATOR");
    }
  });

  test("a Postgres-only single-node release has no Temporal server or settings", async () => {
    const rendered = await render(postgresSingleNode);
    expect(temporalWorkloads(rendered)).toEqual([]);
    expect(temporalSettings(rendered)).toEqual([]);
    expect(rendered).not.toContain("temporalio/");
    const config = runtimeConfig(rendered);
    expect(config.OPENGENI_ORCHESTRATOR).toBe("postgres");
    expect(config.OPENGENI_ORCHESTRATOR_DRAIN).toBeUndefined();
    // Hook Jobs read the incoming release's settings, not the live ConfigMap.
    const snapshots = settingsSnapshots(rendered);
    expect(snapshots.length).toBeGreaterThan(0);
    for (const snapshot of snapshots) {
      expect(snapshot.data?.OPENGENI_ORCHESTRATOR).toBe("postgres");
    }
    // The rest of the single-node profile is unchanged.
    for (const component of ["postgres", "nats", "garage", "worker-turns", "worker-control"]) {
      expect(rendered).toContain(`app.kubernetes.io/component: ${component}`);
    }
  });

  test("a Postgres-only multi-node release has no Temporal endpoint or settings", async () => {
    const rendered = await render(postgresMultiNode);
    expect(temporalWorkloads(rendered)).toEqual([]);
    expect(temporalSettings(rendered)).toEqual([]);
    expect(runtimeConfig(rendered).OPENGENI_ORCHESTRATOR).toBe("postgres");
  });

  test("transitional release keeps embedded Temporal for draining", async () => {
    const rendered = await render(singleNode, { orchestrator: { backend: "postgres" } });
    expect(temporalWorkloads(rendered).map((manifest) => manifest.kind)).toContain("Deployment");
    expect(rendered).toContain("name: OPENGENI_TEMPORAL_HOST");
    expect(runtimeConfig(rendered).OPENGENI_ORCHESTRATOR).toBe("postgres");
  });

  test("drain renders only when it differs from auto", async () => {
    for (const [drain, expected] of [
      [true, "true"],
      ["true", "true"],
      [false, "false"],
      ["false", "false"],
    ] as const) {
      const config = runtimeConfig(await render([], { orchestrator: { drain } }));
      expect(config.OPENGENI_ORCHESTRATOR_DRAIN).toBe(expected);
      expect(config.OPENGENI_ORCHESTRATOR).toBeUndefined();
    }
  });

  test("an explicit config entry is honoured and must agree", async () => {
    const config = runtimeConfig(
      await render([], { config: { OPENGENI_ORCHESTRATOR: "postgres" } }),
    );
    expect(config.OPENGENI_ORCHESTRATOR).toBe("postgres");
    const agreeing = runtimeConfig(
      await render([], {
        orchestrator: { backend: "postgres" },
        config: { OPENGENI_ORCHESTRATOR: "postgres" },
      }),
    );
    expect(agreeing.OPENGENI_ORCHESTRATOR).toBe("postgres");
    const conflict = await helmTemplate([], {
      orchestrator: { backend: "postgres" },
      config: { OPENGENI_ORCHESTRATOR: "temporal" },
    });
    expect(conflict.code).not.toBe(0);
    expect(conflict.stderr).toContain("conflicts with config.OPENGENI_ORCHESTRATOR");
  });

  test("unknown engine values fail rendering", async () => {
    for (const orchestrator of [{ backend: "dbos" }, { drain: "sometimes" }]) {
      const result = await helmTemplate([], { orchestrator });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("orchestrator");
    }
  });

  test("turn-worker autoscaling keeps the same metrics and scaler rules", async () => {
    const extra = ["--api-versions", "monitoring.coreos.com/v1"];
    const scaling = (rendered: string) =>
      manifests(rendered)
        .filter(
          (manifest) =>
            manifest.kind === "HorizontalPodAutoscaler" ||
            (manifest.kind === "PrometheusRule" && manifest.metadata.name.includes("scaler")),
        )
        .map((manifest) => ({
          kind: manifest.kind,
          name: manifest.metadata.name,
          spec: manifest.spec,
        }));
    const temporal = scaling(await render([], observedAutoscaling, extra));
    const postgres = scaling(
      await render(
        [],
        {
          ...observedAutoscaling,
          orchestrator: { backend: "postgres" },
          config: { OPENGENI_TEMPORAL_NAMESPACE: null, OPENGENI_TEMPORAL_TASK_QUEUE: null },
        },
        extra,
      ),
    );
    expect(temporal.map((entry) => entry.kind)).toContain("PrometheusRule");
    expect(JSON.stringify(temporal)).toContain("opengeni_turn_worker_demand");
    expect(postgres).toEqual(temporal);
  });
});
