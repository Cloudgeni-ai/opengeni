import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  computeMetricNames,
  selectedMetrics,
} from "../../../observability/dashboards/compute-metrics";
import { run, testTool } from "./queue-demand-tooling";

// The alerts for runner pools without a leader, or whose warm template no
// longer follows its branch, evaluated by Prometheus's own test tool: a pool
// refreshed every 6 hours, each refresh given 2, is late after 14.

type Rule = {
  alert: string;
  expr: string;
  for: string;
  labels: Record<string, string>;
  annotations: Record<string, string>;
};
type Manifest = {
  kind: string;
  metadata: { name: string; labels: Record<string, string> };
  spec: any;
};

const tools = Promise.all([testTool("helm"), testTool("promtool", "3.5.0")]);

const enabled = {
  postgres: { enabled: true },
  computeControl: {
    enabled: true,
    image: { tag: "sha-0123456789abcdef0123456789abcdef01234567" },
    database: { existingSecret: "compute-db" },
    keys: { existingSecret: "compute-keys" },
    hostsTls: { secretName: "compute-hosts-tls" },
    hostUrl: "https://compute-control.example.com:8443",
    archive: "gs://example-archive/archive",
    e2b: { enabled: true, templates: { "github-runner": "runner:4x8192x30720" } },
  },
  observability: { serviceMonitor: { enabled: true }, prometheusRule: { enabled: true } },
};
const pool = {
  name: "ci",
  scope: "example-org/monorepo",
  template: "github-runner",
  github: { existingSecret: "ci-github" },
  compute: { existingSecret: "ci-compute" },
};
const warm = { repo: "example-org/monorepo", everySeconds: 6 * 3600, withinSeconds: 2 * 3600 };
const pools = {
  metrics: { port: 9464 },
  pools: [
    { ...pool, warm },
    { ...pool, name: "cold" },
  ],
};

async function render(values: object): Promise<Manifest[]> {
  const [helm] = await tools;
  const directory = await mkdtemp(join(tmpdir(), "compute-runners-values-"));
  try {
    const file = join(directory, "values.json");
    await writeFile(file, JSON.stringify(values));
    const result = await run([
      helm,
      "template",
      "fixture",
      resolve(import.meta.dir, ".."),
      "--namespace",
      "fixture",
      "--api-versions",
      "monitoring.coreos.com/v1",
      "--values",
      file,
    ]);
    if (result.code !== 0) throw new Error(result.stderr);
    return result.stdout
      .split(/^---$/m)
      .map((text) => Bun.YAML.parse(text) as Manifest | null)
      .filter((manifest) => manifest !== null)
      .filter(
        (manifest) => manifest.metadata.labels["app.kubernetes.io/component"] === "compute-runners",
      );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const own = 'namespace="fixture",release="fixture",pool="ci"';
const behind = `compute_runners_warm_template_behind_seconds{${own},pod="a"}`;
const missing = `compute_runners_warm_template_missing{${own},pod="a"}`;
const unread = `compute_runners_warm_branch_unread{${own},pod="a"}`;
const leader = `compute_runners_leader{${own},pod="a"}`;
const refreshes = (result: string, pod = "a") =>
  `compute_runners_warm_refreshes_total{${own},pod="${pod}",result="${result}"}`;

/** A gauge that grows with time: `hours` of it from `from` hours on, a sample a minute. */
const ageing = (from: number, hours: number) => `${from * 3600}+60x${hours * 60 - 1}`;

type Case = {
  name: string;
  series: { series: string; values: string }[];
  alert: string;
  at: string;
  /** What the alert says it found; absent, it does not fire. */
  says?: string;
  /** Whether an alert that names no value fires. */
  fires?: boolean;
};

async function evaluate(groups: { rules: Rule[] }[], cases: Case[]) {
  const [, promtool] = await tools;
  const directory = await mkdtemp(join(tmpdir(), "compute-runners-alerts-"));
  try {
    await writeFile(join(directory, "rules.yaml"), Bun.YAML.stringify({ groups }));
    await writeFile(
      join(directory, "tests.yaml"),
      Bun.YAML.stringify({
        rule_files: ["rules.yaml"],
        evaluation_interval: "1m",
        tests: cases.map((item) => {
          const rule = groups
            .flatMap((group) => group.rules)
            .find((candidate) => candidate.alert === item.alert)!;
          const annotations = Object.fromEntries(
            Object.entries(rule.annotations).map(([key, text]) => [
              key,
              text.replaceAll("{{ $labels.pool }}", "ci"),
            ]),
          );
          return {
            name: item.name,
            interval: "1m",
            input_series: item.series,
            alert_rule_test: [
              {
                eval_time: item.at,
                alertname: item.alert,
                exp_alerts:
                  item.says || item.fires
                    ? [
                        {
                          exp_labels: {
                            namespace: "fixture",
                            release: "fixture",
                            environment: "production",
                            pool: "ci",
                            ...rule.labels,
                          },
                          exp_annotations: {
                            ...annotations,
                            ...(item.says ? { value: item.says } : {}),
                          },
                        },
                      ]
                    : [],
              },
            ],
          };
        }),
      }),
    );
    const tested = await run([promtool, "test", "rules", "tests.yaml"], directory);
    expect(tested.code, tested.stdout + tested.stderr).toBe(0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe("runner pools' metrics", () => {
  test("are off unless a port is given", async () => {
    const manifests = await render({ ...enabled, computeRunners: { pools: pools.pools } });
    expect(manifests.map((manifest) => manifest.kind).sort()).toEqual([
      "Deployment",
      "Deployment",
      "ServiceAccount",
    ]);
    expect(JSON.stringify(manifests)).not.toContain("metrics");
  });

  test("are scraped from a Service of their own, which only the scraper reaches", async () => {
    const monitoring = {
      namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "monitoring" } },
      podSelector: {},
    };
    const manifests = await render({
      ...enabled,
      networkPolicy: { enabled: true, monitoring },
      computeRunners: {
        ...pools,
        pools: [
          {
            ...pool,
            warm,
            cache: {
              store: "gs://example-cache/runners",
              url: "https://runner-cache.example.com",
              existingSecret: "ci-cache",
            },
          },
        ],
      },
    });
    const of = (kind: string, name: string) =>
      manifests.find((manifest) => manifest.kind === kind && manifest.metadata.name === name)!;
    const runner = of("Deployment", "fixture-opengeni-runners-ci").spec.template.spec.containers[0];
    expect(runner.args).toContain("--metrics-listen=0.0.0.0:9464");
    expect(runner.ports).toContainEqual({ name: "metrics", containerPort: 9464 });

    const service = of("Service", "fixture-opengeni-compute-runners");
    expect(service.spec.ports).toEqual([
      { name: "metrics", port: 9464, targetPort: "metrics", protocol: "TCP" },
    ]);
    expect(service.spec.selector["opengeni.ai/runner-pool"]).toBeUndefined();
    const monitor = of("ServiceMonitor", "fixture-opengeni-compute-runners").spec;
    expect(service.metadata.labels).toMatchObject(monitor.selector.matchLabels);
    expect(monitor.endpoints[0].port).toBe("metrics");
    // The cache's Service, which runners reach from outside, has no metrics.
    const cache = of("Service", "fixture-opengeni-runners-ci");
    expect(cache.spec.ports.map((port: { name: string }) => port.name)).toEqual(["cache"]);
    expect(cache.metadata.labels["opengeni.ai/metrics-endpoint"]).toBeUndefined();

    expect(of("NetworkPolicy", "fixture-opengeni-compute-runners").spec.ingress).toEqual([
      { from: [monitoring], ports: [{ protocol: "TCP", port: 9464 }] },
    ]);
    expect(of("NetworkPolicy", "fixture-opengeni-runners-ci").spec.ingress).toEqual([
      { ports: [{ protocol: "TCP", port: 8080 }] },
    ]);
  });
});

describe("warm template alerts", () => {
  async function rules() {
    const manifests = await render({ ...enabled, computeRunners: pools });
    const rule = manifests.find((manifest) => manifest.kind === "PrometheusRule")!;
    return rule.spec.groups as { rules: Rule[] }[];
  }

  test("cover the pools that keep one, by their own settings", async () => {
    const all = (await rules()).flatMap((group) => group.rules);
    const found = all.filter((rule) => rule.expr.includes('pool="ci"'));
    expect(found.map((rule) => [rule.alert, rule.for])).toEqual([
      ["OpenGeniRunnerPoolNoLeader", "15m"],
      ["OpenGeniRunnerTemplateOld", "15m"],
      ["OpenGeniRunnerTemplateMissing", "50400s"],
      ["OpenGeniRunnerBranchUnread", "50400s"],
    ]);
    expect(found[1]!.expr).toContain("> 50400");
    const emitted = computeMetricNames();
    for (const rule of found) {
      const named = selectedMetrics(rule.expr);
      expect(named.length).toBeGreaterThan(0);
      for (const name of named) expect(emitted).toContain(name);
    }
    // One that keeps none is only watched for a leader.
    const others = all.filter((rule) => !found.includes(rule));
    expect(others.map((rule) => [rule.alert, rule.labels.pool])).toEqual([
      ["OpenGeniRunnerPoolNoLeader", "cold"],
    ]);
  });

  test("fire while the branch cannot be read, through a restart, but not for a passing fault", async () => {
    const alert = "OpenGeniRunnerBranchUnread";
    const b = unread.replace('pod="a"', 'pod="b"');
    const current = { series: behind, values: "0x1199" };
    await evaluate(await rules(), [
      {
        name: "not yet two refreshes",
        series: [current, { series: unread, values: "1x1199" }],
        alert,
        at: "13h55m",
      },
      {
        name: "two refreshes, a restart between them",
        series: [
          current,
          { series: unread, values: "1x599" },
          { series: b, values: "_x609 1x600" },
        ],
        alert,
        at: "14h35m",
        fires: true,
      },
      {
        name: "read once in between",
        series: [current, { series: unread, values: "1x599 0 1x599" }],
        alert,
        at: "15h",
      },
      {
        name: "read again",
        series: [current, { series: unread, values: "1x900 0x299" }],
        alert,
        at: "15h5m",
      },
    ]);
  }, 60_000);

  test("fire while no replica leads or none is scraped, but not while another takes over", async () => {
    const alert = "OpenGeniRunnerPoolNoLeader";
    const b = leader.replace('pod="a"', 'pod="b"');
    const other = { series: leader.replace('pool="ci"', 'pool="cold"'), values: "1x120" };
    await evaluate(await rules(), [
      {
        name: "two standing by",
        series: [other, { series: leader, values: "1x60 0x60" }, { series: b, values: "0x120" }],
        alert,
        at: "1h20m",
        fires: true,
      },
      {
        name: "none scraped",
        series: [other, { series: leader, values: "1x60 _x60" }],
        alert,
        at: "1h30m",
        fires: true,
      },
      {
        name: "another took over",
        series: [
          other,
          { series: leader, values: "1x60 _x60" },
          { series: b, values: "0x65 1x55" },
        ],
        alert,
        at: "1h30m",
      },
    ]);
  }, 60_000);

  test("fire after two missed refreshes, not after one, and not on a quiet branch", async () => {
    const old = "OpenGeniRunnerTemplateOld";
    // Refreshes fail 8 and 14 hours after the template was made.
    const failed = [
      { series: behind, values: ageing(0, 20) },
      { series: refreshes("failed"), values: "0x479 1x359 2x359" },
      { series: refreshes("made"), values: "0x1199" },
    ];
    await evaluate(await rules(), [
      { name: "one missed", series: failed, alert: old, at: "13h55m" },
      {
        name: "two missed",
        series: failed,
        alert: old,
        at: "14h30m",
        says: "14h 30m 0s behind; refreshes in that time: 2 failed",
      },
      {
        name: "the second came just in time",
        series: [{ series: behind, values: `${ageing(0, 14)} 0x300` }],
        alert: old,
        at: "14h20m",
      },
      {
        name: "none started",
        series: [
          { series: behind, values: ageing(0, 20) },
          { series: refreshes("failed"), values: "0x1199" },
        ],
        alert: old,
        at: "15h",
        says: "15h 0m 0s behind; refreshes in that time: none started",
      },
      {
        name: "a quiet branch",
        series: [{ series: behind, values: "0x3000" }],
        alert: old,
        at: "48h",
      },
      {
        name: "another release's pool",
        series: [
          {
            series: behind.replace('release="fixture"', 'release="other"'),
            values: ageing(0, 20),
          },
        ],
        alert: old,
        at: "15h",
      },
    ]);
  }, 60_000);

  test("last through a restart of the pool's service", async () => {
    // The first replica goes after 14 hours and 20 minutes, and another
    // leads five minutes later, with counters that start over.
    const until = 14 * 60 + 20;
    const restarted = [
      { series: behind, values: `0+60x${until - 1}` },
      {
        series: behind.replace('pod="a"', 'pod="b"'),
        values: `_x${until + 5} ${(until + 5) * 60}+60x300`,
      },
      { series: refreshes("failed"), values: `0x479 1x${until - 481}` },
      { series: refreshes("failed", "b"), values: `_x${until + 5} 0x300` },
    ];
    await evaluate(await rules(), [
      {
        name: "between the two",
        series: restarted,
        alert: "OpenGeniRunnerTemplateOld",
        at: "14h23m",
        says: "14h 19m 0s behind; refreshes in that time: 1 failed",
      },
      {
        name: "after it",
        series: restarted,
        alert: "OpenGeniRunnerTemplateOld",
        at: "15h",
        says: "15h 0m 0s behind; refreshes in that time: 1 failed",
      },
    ]);
  }, 60_000);

  test("cover a pool that never got one", async () => {
    const alert = "OpenGeniRunnerTemplateMissing";
    const never = [
      { series: missing, values: "1x599" },
      { series: missing.replace('pod="a"', 'pod="b"'), values: "_x609 1x600" },
      { series: refreshes("not_started"), values: "0+1x599" },
    ];
    await evaluate(await rules(), [
      { name: "one missed", series: never, alert, at: "13h55m" },
      {
        name: "two missed, a restart between them",
        series: [
          { series: missing, values: "1x599" },
          { series: missing.replace('pod="a"', 'pod="b"'), values: "_x609 1x600" },
          { series: refreshes("failed"), values: "0x479 1x119" },
          { series: refreshes("failed", "b"), values: "_x609 0x229 1x300" },
        ],
        alert,
        at: "14h5m",
        says: "refreshes in that time: 2 failed",
      },
      {
        name: "made late",
        series: [{ series: missing, values: "1x700 0x600" }],
        alert,
        at: "15h",
      },
    ]);
  }, 60_000);
});
