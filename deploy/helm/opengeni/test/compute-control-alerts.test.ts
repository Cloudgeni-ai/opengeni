import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  computeMetricNames,
  selectedMetrics,
} from "../../../observability/dashboards/compute-metrics";
import { expandAlertAnnotations, expandAlertTemplate } from "./prometheus-alert-template";
import { run, testTool } from "./queue-demand-tooling";

// Opengeni compute's alerts: the control service's, from the replicas the
// ServiceMonitor scrapes, and its hosts', from the metrics the service passes
// on to Prometheus. A host's series carry no release labels; each host alert
// is scoped by the release's leader listing the host in
// compute_fleet_host_info.

type Rule = {
  alert?: string;
  expr: string;
  for?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
};
type Group = { name: string; labels: Record<string, string>; rules: Rule[] };

const tools = Promise.all([testTool("helm"), testTool("promtool", "3.5.0")]);

const enabled = [
  "postgres.enabled=true",
  "computeControl.enabled=true",
  "computeControl.image.tag=sha-0123456789abcdef0123456789abcdef01234567",
  "computeControl.database.existingSecret=compute-db",
  "computeControl.keys.existingSecret=compute-keys",
  "computeControl.hostsTls.secretName=compute-hosts-tls",
  "computeControl.hostUrl=https://compute-control.example.com:8443",
  "computeControl.archive=gs://example-archive/archive",
  "computeControl.metrics.port=9464",
  "observability.serviceMonitor.enabled=true",
  "observability.prometheusRule.enabled=true",
];
const hostsTo = "computeControl.metrics.hostsTo=http://prometheus:9090/api/v1/otlp/v1/metrics";

async function render(sets: string[]): Promise<Group[]> {
  const [helm] = await tools;
  const result = await run([
    helm,
    "template",
    "fixture",
    resolve(import.meta.dir, ".."),
    "--namespace",
    "fixture",
    "--api-versions",
    "monitoring.coreos.com/v1",
    ...sets.flatMap((set) => ["--set", set]),
    "--show-only",
    "templates/compute-control-prometheusrule.yaml",
  ]);
  if (result.code !== 0) {
    if (result.stderr.includes("could not find template")) return [];
    throw new Error(result.stderr);
  }
  const manifest = Bun.YAML.parse(result.stdout) as { spec: { groups: Group[] } } | null;
  return manifest?.spec.groups ?? [];
}

function alerts(groups: Group[]): Map<string, Rule> {
  return new Map(
    groups
      .flatMap((group) => group.rules)
      .flatMap((rule) => (rule.alert ? [[rule.alert, rule]] : [])),
  );
}

const scope = { namespace: "fixture", release: "fixture", environment: "production" };
const own = 'namespace="fixture",release="fixture"';
const other = 'namespace="fixture",release="other"';

type Case = {
  name: string;
  series: { series: string; values: string }[];
  alert: string;
  at: string;
  fires: { labels?: Record<string, string>; value?: number }[];
};

async function evaluate(groups: Group[], cases: Case[]) {
  const [, promtool] = await tools;
  const rules = alerts(groups);
  const directory = await mkdtemp(join(tmpdir(), "compute-control-alerts-"));
  try {
    await writeFile(join(directory, "rules.yaml"), Bun.YAML.stringify({ groups }));
    await writeFile(
      join(directory, "tests.yaml"),
      Bun.YAML.stringify({
        rule_files: ["rules.yaml"],
        evaluation_interval: "30s",
        tests: cases.map((item) => {
          const rule = rules.get(item.alert);
          if (!rule) throw new Error(`no alert ${item.alert}`);
          return {
            name: item.name,
            interval: "30s",
            input_series: item.series,
            alert_rule_test: [
              {
                eval_time: item.at,
                alertname: item.alert,
                exp_alerts: item.fires.map(({ labels = {}, value = 0 }) => ({
                  exp_labels: { ...scope, ...rule.labels, ...labels },
                  exp_annotations: expandAlertAnnotations(rule.annotations ?? {}, {
                    value,
                    labels,
                  }),
                })),
              },
            ],
          };
        }),
      }),
    );
    const checked = await run([promtool, "check", "rules", "rules.yaml"], directory);
    expect(checked.code, checked.stdout + checked.stderr).toBe(0);
    const tested = await run([promtool, "test", "rules", "tests.yaml"], directory);
    expect(tested.code, tested.stdout + tested.stderr).toBe(0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** A host this release's leader lists, and one only another release does. */
const fleet = [
  { series: `compute_fleet_host_info{${own},host_name="h1",state="live"}`, values: "1x60" },
  { series: `compute_fleet_host_info{${other},host_name="h2",state="live"}`, values: "1x60" },
];

describe("compute alerts", () => {
  test("need the control service's metrics, ServiceMonitor and rules", async () => {
    expect(
      await render(enabled.filter((set) => !set.startsWith("observability.serviceMonitor"))),
    ).toEqual([]);
    expect(
      await render(enabled.filter((set) => !set.startsWith("computeControl.metrics.port"))),
    ).toEqual([]);
    expect(
      await render(enabled.filter((set) => !set.startsWith("observability.prometheusRule"))),
    ).toEqual([]);
  }, 180_000);

  test("host alerts need the hosts' metrics", async () => {
    const without = [...alerts(await render(enabled)).keys()];
    const all = [...alerts(await render([...enabled, hostsTo])).keys()];
    expect(without).toContain("OpenGeniComputeControlDown");
    expect(without).not.toContain("OpenGeniComputeHostAlarm");
    expect(all).toContain("OpenGeniComputeHostAlarm");
    expect(all.length).toBeGreaterThan(without.length);
  }, 60_000);

  test("query only metrics compute emits", async () => {
    const emitted = computeMetricNames();
    for (const [name, rule] of alerts(await render([...enabled, hostsTo]))) {
      for (const metric of selectedMetrics(rule.expr)) {
        if (metric === "up") continue;
        expect(emitted.has(metric), `${name}: ${metric}`).toBe(true);
      }
    }
  }, 60_000);

  test("booking headroom remains diagnostic; actual fleet refusals still alert", async () => {
    const rules = alerts(await render([...enabled, hostsTo]));
    expect(rules.has("OpenGeniComputeHostDiskLow")).toBe(true);
    const bookingMetrics = new Set([
      "compute_fleet_host_disk_free_bytes",
      "compute_fleet_host_disk_booking_headroom_bytes",
    ]);
    expect(
      [...rules].filter(([, rule]) =>
        selectedMetrics(rule.expr).some((metric) => bookingMetrics.has(metric)),
      ),
    ).toEqual([]);
    // Reclaimable disk counts only toward the physical-space alert.
    expect(
      [...rules]
        .filter(([, rule]) =>
          selectedMetrics(rule.expr).includes("compute_fleet_host_disk_reclaimable_bytes"),
        )
        .map(([name]) => name),
    ).toEqual(["OpenGeniComputeHostDiskLow"]);
    expect(rules.has("OpenGeniComputeNoCapacity")).toBe(true);
    expect(rules.has("OpenGeniComputeHostAlarm")).toBe(true);
    expect(rules.has("OpenGeniComputeSandboxesUnhealthy")).toBe(true);
    const emitted = computeMetricNames();
    expect(emitted.has("compute_fleet_host_disk_free_bytes")).toBe(false);
    expect(emitted.has("compute_fleet_host_disk_booking_headroom_bytes")).toBe(true);
    expect(emitted.has("compute_fleet_host_disk_available_bytes")).toBe(true);
    expect(emitted.has("compute_fleet_host_disk_reclaimable_bytes")).toBe(true);
  }, 60_000);

  test("every alert carries plain-language notification copy", async () => {
    const required = ["summary", "headline", "user_impact", "next_step"];
    const allowed = new Set([...required, "value", "description", "action", "runbook_url"]);
    for (const [name, rule] of alerts(await render([...enabled, hostsTo]))) {
      const annotations = rule.annotations ?? {};
      for (const key of required) expect(annotations[key]?.trim(), `${name} ${key}`).toBeTruthy();
      for (const key of Object.keys(annotations))
        expect(allowed.has(key), `${name} ${key}`).toBe(true);
      const sample = {
        value: 0.5,
        labels: { host_name: "compute-host-abcd", compute_alarm: "copy_lost" },
      };
      const headline = expandAlertTemplate(annotations.headline!, sample);
      expect(headline.length, `${name} headline`).toBeLessThanOrEqual(70);
      expect(headline).not.toMatch(/^Open[Gg]eni\b/);
      for (const [key, text] of Object.entries(annotations)) {
        expect(text, `${name}.${key}`).not.toMatch(/\bOpenGeni\b/);
        expect(() => expandAlertTemplate(text, sample), `${name}.${key}`).not.toThrow();
      }
      if (rule.expr.trim().startsWith("absent(")) expect(annotations.value).toBeUndefined();
      if (rule.labels?.severity === "critical") {
        expect(annotations.runbook_url, `${name} runbook`).toMatch(
          /^https:\/\/github\.com\/Cloudgeni-ai\/opengeni\/blob\/main\/compute\/docs\/operations\.md#[a-z0-9-]+$/,
        );
      }
    }
  }, 60_000);

  // Hosts keep idle copies, unused templates and cached images as cache and
  // free them when a booking runs short (ADR 30), so a disk full of cache is
  // not low. DiskLow judges available plus reclaimable against 10%, with a
  // 3% floor on available alone (under the hosts' default 5% reserve) for
  // relief that does not keep up. Its value is available plus reclaimable.
  test("disk low counts what the host frees on its own, with a floor on raw space", async () => {
    const groups = await render([...enabled, hostsTo]);
    const cases: {
      name: string;
      available: number | null;
      reclaimable: number | null;
      fires: number | null;
    }[] = [
      { name: "low raw space, much reclaimable", available: 5, reclaimable: 60, fires: null },
      { name: "low raw space, little reclaimable", available: 5, reclaimable: 3, fires: 0.08 },
      {
        name: "low raw space, no reclaimable reported",
        available: 5,
        reclaimable: null,
        fires: 0.05,
      },
      {
        name: "raw space under the floor despite reclaimable",
        available: 2,
        reclaimable: 80,
        fires: 0.82,
      },
      { name: "zero raw space is real", available: 0, reclaimable: 0, fires: 0 },
      { name: "exactly at both thresholds", available: 3, reclaimable: 7, fires: null },
      { name: "healthy", available: 70, reclaimable: 10, fires: null },
      { name: "healthy, no reclaimable reported", available: 70, reclaimable: null, fires: null },
      {
        name: "older host has unknown filesystem space",
        available: null,
        reclaimable: 0,
        fires: null,
      },
    ];
    await evaluate(
      groups,
      cases.map(({ name, available, reclaimable, fires }) => ({
        name,
        series: [
          { series: `compute_fleet_host_disk_bytes{${own},host_name="h1"}`, values: "100x60" },
          {
            series: `compute_fleet_host_disk_booking_headroom_bytes{${own},host_name="h1"}`,
            values: "0x60",
          },
          // Another release's readings of the same host name never count.
          {
            series: `compute_fleet_host_disk_available_bytes{${other},host_name="h1"}`,
            values: "0x60",
          },
          {
            series: `compute_fleet_host_disk_reclaimable_bytes{${other},host_name="h1"}`,
            values: "100000x60",
          },
          { series: `compute_fleet_host_disk_bytes{${other},host_name="h1"}`, values: "100000x60" },
          ...(available === null
            ? []
            : [
                {
                  series: `compute_fleet_host_disk_available_bytes{${own},host_name="h1"}`,
                  values: `${available}x60`,
                },
              ]),
          ...(reclaimable === null
            ? []
            : [
                {
                  series: `compute_fleet_host_disk_reclaimable_bytes{${own},host_name="h1"}`,
                  values: `${reclaimable}x60`,
                },
              ]),
        ],
        alert: "OpenGeniComputeHostDiskLow",
        at: "20m",
        fires: fires === null ? [] : [{ labels: { host_name: "h1" }, value: fires }],
      })),
    );
  }, 60_000);

  test("fire on what they describe, for this release's hosts only", async () => {
    const groups = await render([...enabled, hostsTo]);
    await evaluate(groups, [
      {
        name: "control down",
        series: [
          {
            series: `up{${own},opengeni_workload_component="compute-control",pod="a"}`,
            values: "0x20",
          },
          {
            series: `up{${other},opengeni_workload_component="compute-control",pod="b"}`,
            values: "1x20",
          },
        ],
        alert: "OpenGeniComputeControlDown",
        at: "6m",
        fires: [{}],
      },
      {
        name: "control up",
        series: [
          {
            series: `up{${own},opengeni_workload_component="compute-control",pod="a"}`,
            values: "0x20",
          },
          {
            series: `up{${own},opengeni_workload_component="compute-control",pod="b"}`,
            values: "1x20",
          },
        ],
        alert: "OpenGeniComputeControlDown",
        at: "6m",
        fires: [],
      },
      {
        name: "no replica leads",
        series: [
          { series: `compute_control_leader{${own},pod="a"}`, values: "0x20" },
          { series: `compute_control_leader{${own},pod="b"}`, values: "0x20" },
        ],
        alert: "OpenGeniComputeNoLeader",
        at: "6m",
        fires: [{}],
      },
      {
        name: "pointers wait on old hosts",
        series: [
          { series: `compute_control_pointers_waiting_hosts{${own},pod="a"}`, values: "2x80" },
          { series: `compute_control_pointers_waiting_hosts{${other},pod="b"}`, values: "0x80" },
        ],
        alert: "OpenGeniComputePointersWaiting",
        at: "31m",
        fires: [{ value: 2 }],
      },
      {
        name: "pointers moved in after a while",
        series: [
          {
            series: `compute_control_pointers_waiting_hosts{${own},pod="a"}`,
            values: "1x20 0x60",
          },
        ],
        alert: "OpenGeniComputePointersWaiting",
        at: "31m",
        fires: [],
      },
      {
        name: "a host lost",
        series: [
          {
            series: `compute_control_hosts_given_up_total{${own},pod="a",cause="lost"}`,
            values: "0x5 1x20",
          },
          {
            series: `compute_control_hosts_given_up_total{${own},pod="a",cause="removed"}`,
            values: "0x20",
          },
        ],
        alert: "OpenGeniComputeHostGivenUp",
        at: "5m",
        fires: [{ value: 1 }],
      },
      {
        name: "a drained host removed as planned",
        series: [
          {
            series: `compute_control_hosts_given_up_total{${own},pod="a",cause="lost"}`,
            values: "0x20",
          },
          {
            series: `compute_control_hosts_given_up_total{${own},pod="a",cause="removed"}`,
            values: "0x5 1x20",
          },
        ],
        alert: "OpenGeniComputeHostGivenUp",
        at: "5m",
        fires: [],
      },
      {
        name: "an alarm on this release's host",
        series: [
          ...fleet,
          {
            series: `compute_alarm_count_total{job="compute-host",instance="h1",host_name="h1",compute_alarm="copy_lost"}`,
            values: "0x10 1x20",
          },
          {
            series: `compute_alarm_count_total{job="compute-host",instance="h2",host_name="h2",compute_alarm="copy_lost"}`,
            values: "0x10 1x20",
          },
        ],
        alert: "OpenGeniComputeHostAlarm",
        at: "7m",
        fires: [{ labels: { host_name: "h1", compute_alarm: "copy_lost" }, value: 1 }],
      },
      {
        name: "a live host without metrics",
        series: [
          ...fleet,
          { series: `compute_fleet_host_info{${own},host_name="h3",state="live"}`, values: "1x60" },
          {
            series: `compute_fleet_host_info{${own},host_name="h4",state="draining"}`,
            values: "1x60",
          },
          {
            series: `compute_sample_age_seconds{job="compute-host",host_name="h1"}`,
            values: "1x60",
          },
        ],
        alert: "OpenGeniComputeHostMetricsMissing",
        at: "20m",
        fires: [{ labels: { host_name: "h3" }, value: 1 }],
      },
      {
        name: "a stuck agent",
        series: [
          ...fleet,
          {
            series: `compute_sample_age_seconds{job="compute-host",host_name="h1"}`,
            values: "0+30x30",
          },
          {
            series: `compute_sample_age_seconds{job="compute-host",host_name="h2"}`,
            values: "0+30x30",
          },
        ],
        alert: "OpenGeniComputeHostAgentStuck",
        at: "10m",
        fires: [{ labels: { host_name: "h1" }, value: 600 }],
      },
      {
        name: "memory pressure",
        series: [
          ...fleet,
          {
            // 300 ms of every second stalled.
            series: `compute_host_pressure_stall_microseconds_total{job="compute-host",host_name="h1",compute_resource="memory",compute_pressure="full"}`,
            values: "0+9000000x60",
          },
          {
            series: `compute_host_pressure_stall_microseconds_total{job="compute-host",host_name="h1",compute_resource="memory",compute_pressure="some"}`,
            values: "0+29000000x60",
          },
        ],
        alert: "OpenGeniComputeHostMemoryPressure",
        at: "20m",
        fires: [{ labels: { host_name: "h1" }, value: 0.3 }],
      },
      {
        name: "swap slots running out",
        series: [
          ...fleet,
          {
            series: `compute_host_swap_total_bytes{job="compute-host",host_name="h1"}`,
            values: "1000x60",
          },
          {
            series: `compute_host_swap_free_bytes{job="compute-host",host_name="h1"}`,
            values: "500x10 100x50",
          },
          // Another release's host never fires.
          {
            series: `compute_host_swap_total_bytes{job="compute-host",host_name="h2"}`,
            values: "1000x60",
          },
          {
            series: `compute_host_swap_free_bytes{job="compute-host",host_name="h2"}`,
            values: "0x60",
          },
        ],
        alert: "OpenGeniComputeHostSwapSlotsLow",
        at: "20m",
        fires: [{ labels: { host_name: "h1" }, value: 0.1 }],
      },
      {
        name: "swap slots low only briefly",
        series: [
          ...fleet,
          {
            series: `compute_host_swap_total_bytes{job="compute-host",host_name="h1"}`,
            values: "1000x60",
          },
          {
            series: `compute_host_swap_free_bytes{job="compute-host",host_name="h1"}`,
            values: "500x10 100x2 500x48",
          },
        ],
        alert: "OpenGeniComputeHostSwapSlotsLow",
        at: "12m",
        fires: [],
      },
      {
        name: "API failures with enough requests",
        series: [
          {
            series: `compute_control_requests_total{${own},pod="a",method="POST",route="/v1/sandboxes",outcome="ok"}`,
            values: "0+9x60",
          },
          {
            series: `compute_control_requests_total{${own},pod="a",method="POST",route="/v1/sandboxes",outcome="host"}`,
            values: "0+1x60",
          },
        ],
        alert: "OpenGeniComputeApiErrors",
        at: "25m",
        fires: [{ value: 0.1 }],
      },
      {
        name: "too few requests to call",
        series: [
          {
            series: `compute_control_requests_total{${own},pod="a",method="POST",route="/v1/sandboxes",outcome="host"}`,
            values: "0+0.02x60",
          },
        ],
        alert: "OpenGeniComputeApiErrors",
        at: "25m",
        fires: [],
      },
      {
        name: "renewals late",
        series: [
          {
            series: `compute_fleet_host_renewal_age_seconds{${own},pod="a",host_name="h1"}`,
            values: "1 8 1 1x60",
          },
          {
            series: `compute_fleet_host_renewal_age_seconds{${own},pod="a",host_name="h5"}`,
            values: "1 8 1 1x10 9 1x50",
          },
        ],
        alert: "OpenGeniComputeHostRenewalsLate",
        at: "20m",
        fires: [],
      },
      // Late at 30s, then every four minutes until 16 minutes, then on time:
      // pending from 30s, firing from 10.5 minutes, and resolved once no
      // five-minute window holds a late renewal, at 21 minutes.
      ...(
        [
          ["10m", false],
          ["11m", true],
          ["20m", true],
          ["21m", false],
        ] as const
      ).map(([at, fires]) => ({
        name: `renewals late every four minutes, then on time, at ${at}`,
        series: [
          {
            series: `compute_fleet_host_renewal_age_seconds{${own},pod="a",host_name="h1"}`,
            values: "1 8 1 1 1 1 1 1" + " 8 1 1 1 1 1 1 1".repeat(4) + " 1x40",
          },
        ],
        alert: "OpenGeniComputeHostRenewalsLate",
        at,
        fires: fires ? [{ labels: { host_name: "h1" }, value: 8 }] : [],
      })),
      {
        name: "fully booked hosts without refused requests are not a capacity incident",
        series: [
          {
            series: `compute_fleet_host_disk_bytes{${own},pod="a",host_name="h1"}`,
            values: "1000x60",
          },
          {
            series: `compute_fleet_host_disk_booking_headroom_bytes{${own},pod="a",host_name="h1"}`,
            values: "0x60",
          },
          {
            series: `compute_fleet_host_disk_reclaimable_bytes{${own},pod="a",host_name="h1"}`,
            values: "500x60",
          },
          {
            series: `compute_control_requests_total{${own},outcome="no_capacity"}`,
            values: "0x60",
          },
        ],
        alert: "OpenGeniComputeNoCapacity",
        at: "20m",
        fires: [],
      },
      {
        name: "sustained actual capacity refusals still alert",
        series: [
          {
            series: `compute_control_requests_total{${own},outcome="no_capacity"}`,
            values: "0+1x60",
          },
        ],
        alert: "OpenGeniComputeNoCapacity",
        at: "20m",
        fires: [{ value: 20 }],
      },
      {
        name: "another release's refusals do not become this release's incident",
        series: [
          {
            series: `compute_control_requests_total{${own},outcome="no_capacity"}`,
            values: "0x60",
          },
          {
            series: `compute_control_requests_total{${other},outcome="no_capacity"}`,
            values: "0+1x60",
          },
        ],
        alert: "OpenGeniComputeNoCapacity",
        at: "20m",
        fires: [],
      },
      {
        name: "a lost host whose fence keeps failing",
        series: [
          { series: `compute_control_give_up_failures_total{${own},pod="a"}`, values: "0+1x60" },
          { series: `compute_control_give_up_failures_total{${other},pod="b"}`, values: "0+5x60" },
        ],
        alert: "OpenGeniComputeHostGiveUpFailing",
        at: "21m",
        fires: [{ value: 20 }],
      },
      {
        name: "a give-up that failed once and then fenced",
        series: [
          { series: `compute_control_give_up_failures_total{${own},pod="a"}`, values: "0x5 1x60" },
        ],
        alert: "OpenGeniComputeHostGiveUpFailing",
        at: "25m",
        fires: [],
      },
    ]);
  }, 180_000);

  test("wake warning counts attempts, not chats still waiting", async () => {
    const rule = alerts(await render(enabled)).get("OpenGeniComputeHostRefusingWakes")!;
    const copy = expandAlertAnnotations(rule.annotations!, {
      labels: { host_name: "h1" },
      value: 12,
    });
    expect(copy.headline).toBe("Compute host h1 refused wake attempts");
    expect(copy.value).toBe("12 refused attempts (30 min)");
    expect(copy.user_impact).toContain("includes retries");
    expect(copy.next_step).toContain("later successful wake");
    expect(copy.runbook_url).toEndWith("#checking-wake-refusals");
  }, 60_000);

  // The alerts the November 2026 memory-exhaustion incident needed: agents
  // stuck under memory pressure, stopped by their watchdog and registering
  // again, hosts refusing wakes as full, and a fleet at its maximum size.
  test("fire on what compute's incidents look like", async () => {
    const groups = await render(enabled);
    const sixHours = 6 * 120;
    const restarts = (values: string, pod = "a", release = own) => ({
      series: `compute_fleet_host_agent_restarts{${release},pod="${pod}",host_name="h1"}`,
      values,
    });
    const createsBy = (outcome: string, values: string) => ({
      series: `compute_control_requests_total{${own},pod="a",method="POST",route="/v1/sandboxes",outcome="${outcome}"}`,
      values,
    });
    const fleetSeries = (free: number, size: number, max: number, state = "live") => [
      {
        series: `compute_fleet_host_info{${own},pod="a",host_name="h1",state="${state}"}`,
        values: "1x60",
      },
      {
        series: `compute_fleet_host_info{${own},pod="a",host_name="h2",state="draining"}`,
        values: "1x60",
      },
      {
        series: `compute_fleet_host_memory_free_bytes{${own},pod="a",host_name="h1"}`,
        values: `${free}x60`,
      },
      {
        series: `compute_fleet_host_memory_reclaimable_bytes{${own},pod="a",host_name="h1"}`,
        values: "0x60",
      },
      // A draining host's free memory is no room for new sandboxes.
      {
        series: `compute_fleet_host_memory_free_bytes{${own},pod="a",host_name="h2"}`,
        values: `${16 * 2 ** 30}x60`,
      },
      {
        series: `compute_fleet_host_memory_reclaimable_bytes{${own},pod="a",host_name="h2"}`,
        values: "0x60",
      },
      { series: `compute_fleet_group_size{${own},pod="a"}`, values: `${size}x60` },
      { series: `compute_fleet_group_max_size{${own},pod="a"}`, values: `${max}x60` },
    ];
    await evaluate(groups, [
      {
        name: "an agent restarting twice in six hours",
        series: [restarts(`5x100 7x200 9x${sixHours}`)],
        alert: "OpenGeniComputeHostAgentRestarting",
        at: "3h",
        fires: [{ labels: { host_name: "h1" }, value: 2 }],
      },
      {
        name: "one restart, as an in-place upgrade makes, is no alert",
        series: [restarts(`5x100 7x${sixHours}`)],
        alert: "OpenGeniComputeHostAgentRestarting",
        at: "3h",
        fires: [],
      },
      {
        name: "restarts either side of a rollout of the service both count",
        series: [restarts(`5x100 7x40`), restarts(`_x140 7x20 9x${sixHours}`, "b")],
        alert: "OpenGeniComputeHostAgentRestarting",
        at: "3h",
        fires: [{ labels: { host_name: "h1" }, value: 2 }],
      },
      {
        name: "another release's host restarting",
        series: [restarts(`0+1x${sixHours}`, "b", other)],
        alert: "OpenGeniComputeHostAgentRestarting",
        at: "3h",
        fires: [],
      },
      {
        name: "a host first read and a change of leader are no restarts",
        series: [restarts(`_x20 5x100`), restarts(`_x110 5x${sixHours}`, "b")],
        alert: "OpenGeniComputeHostAgentRestarting",
        at: "3h",
        fires: [],
      },
      {
        name: "a host refusing wakes as full, counted on two replicas",
        series: [
          {
            series: `compute_control_host_refusals_total{${own},pod="a",host_name="h1",kind="wake"}`,
            values: "0+1x80",
          },
          {
            series: `compute_control_host_refusals_total{${own},pod="b",host_name="h1",kind="wake"}`,
            values: "0+1x80",
          },
          {
            series: `compute_control_host_refusals_total{${own},pod="a",host_name="h1",kind="place"}`,
            values: "0+9x80",
          },
        ],
        alert: "OpenGeniComputeHostRefusingWakes",
        at: "40m",
        fires: [{ labels: { host_name: "h1" }, value: 120 }],
      },
      {
        name: "refused placements alone go elsewhere and do not page as wakes",
        series: [
          {
            series: `compute_control_host_refusals_total{${own},pod="a",host_name="h1",kind="wake"}`,
            values: "0x80",
          },
          {
            series: `compute_control_host_refusals_total{${own},pod="a",host_name="h1",kind="place"}`,
            values: "0+9x80",
          },
        ],
        alert: "OpenGeniComputeHostRefusingWakes",
        at: "40m",
        fires: [],
      },
      {
        name: "one burst of refused wakes that stops is no alert",
        series: [
          {
            series: `compute_control_host_refusals_total{${own},pod="a",host_name="h1",kind="wake"}`,
            values: "0x4 3x76",
          },
        ],
        alert: "OpenGeniComputeHostRefusingWakes",
        at: "22m",
        fires: [],
      },
      {
        // Two bursts at 15m and 22m. The host can have recovered for eight
        // minutes by the time the warning fires; it measures past pressure.
        name: "repeated refusals can fire after retries stop",
        series: [
          {
            series: `compute_control_host_refusals_total{${own},pod="a",host_name="h1",kind="wake"}`,
            values: "0x29 6x13 12x36",
          },
        ],
        alert: "OpenGeniComputeHostRefusingWakes",
        at: "30m",
        fires: [{ labels: { host_name: "h1" }, value: 12 }],
      },
      {
        name: "another release's host refusing wakes",
        series: [
          {
            series: `compute_control_host_refusals_total{${other},pod="b",host_name="h1",kind="wake"}`,
            values: "0+1x80",
          },
        ],
        alert: "OpenGeniComputeHostRefusingWakes",
        at: "40m",
        fires: [],
      },
      {
        name: "a host silent for half a minute",
        series: [
          {
            series: `compute_fleet_host_renewal_age_seconds{${own},pod="a",host_name="h1"}`,
            values: "1x10 30x10",
          },
        ],
        alert: "OpenGeniComputeHostUnreachable",
        at: "7m",
        fires: [{ labels: { host_name: "h1" }, value: 30 }],
      },
      {
        name: "a silent host given up keeps firing until it is delivered",
        series: [
          {
            series: `compute_fleet_host_renewal_age_seconds{${own},pod="a",host_name="h1"}`,
            values: "1x5 30x2 _x40",
          },
        ],
        alert: "OpenGeniComputeHostUnreachable",
        at: "22m",
        fires: [{ labels: { host_name: "h1" }, value: 30 }],
      },
      {
        name: "a host given up long ago no longer fires",
        series: [
          {
            series: `compute_fleet_host_renewal_age_seconds{${own},pod="a",host_name="h1"}`,
            values: "1x5 30x2 _x40",
          },
        ],
        alert: "OpenGeniComputeHostUnreachable",
        at: "40m",
        fires: [],
      },
      {
        name: "renewals a few seconds late are not unreachable",
        series: [
          {
            series: `compute_fleet_host_renewal_age_seconds{${own},pod="a",host_name="h1"}`,
            values: "1x10 9x10",
          },
        ],
        alert: "OpenGeniComputeHostUnreachable",
        at: "7m",
        fires: [],
      },
      {
        name: "another release's host silent",
        series: [
          {
            series: `compute_fleet_host_renewal_age_seconds{${other},pod="b",host_name="h1"}`,
            values: "1x10 30x10",
          },
        ],
        alert: "OpenGeniComputeHostUnreachable",
        at: "7m",
        fires: [],
      },
      {
        name: "a fleet at its maximum with no room on any live host",
        series: fleetSeries(2 * 2 ** 30, 4, 4),
        alert: "OpenGeniComputeFleetFull",
        at: "20m",
        fires: [{ value: 2 * 2 ** 30 }],
      },
      {
        name: "a fleet with no room that can still grow",
        series: fleetSeries(2 * 2 ** 30, 3, 4),
        alert: "OpenGeniComputeFleetFull",
        at: "20m",
        fires: [],
      },
      {
        name: "a fleet at its maximum with room for another sandbox",
        series: fleetSeries(6 * 2 ** 30, 4, 4),
        alert: "OpenGeniComputeFleetFull",
        at: "20m",
        fires: [],
      },
      {
        name: "creates failing for lack of room and in hosts",
        series: [
          createsBy("ok", "0+4x80"),
          createsBy("no_capacity", "0+1x80"),
          createsBy("host", "0+1x80"),
          // A caller's own mistake is not a failing fleet.
          createsBy("invalid", "0+20x80"),
        ],
        alert: "OpenGeniComputeCreatesFailing",
        at: "40m",
        fires: [{ value: 2 / 6 }],
      },
      {
        name: "a create failure rate above a tenth",
        series: [createsBy("ok", "0+4x80"), createsBy("unknown_outcome", "0+1x80")],
        alert: "OpenGeniComputeCreatesFailing",
        at: "40m",
        fires: [{ value: 0.2 }],
      },
      {
        name: "a single failed create among few",
        series: [createsBy("ok", "0x20 1x80"), createsBy("host", "0x10 1x80")],
        alert: "OpenGeniComputeCreatesFailing",
        at: "40m",
        fires: [],
      },
      {
        name: "a few failures among many creates",
        series: [createsBy("ok", "0+20x80"), createsBy("host", "0+1x80")],
        alert: "OpenGeniComputeCreatesFailing",
        at: "40m",
        fires: [],
      },
      {
        name: "one failed create among a handful over the minimum",
        series: [createsBy("ok", "0x20 8x80"), createsBy("unknown_outcome", "0x20 1x80")],
        alert: "OpenGeniComputeCreatesFailing",
        at: "40m",
        fires: [],
      },
    ]);
  }, 180_000);

  test("take their thresholds from computeControl.alerts", async () => {
    const tuned = await render([
      ...enabled,
      "computeControl.alerts.spareMemoryMib=0",
      "computeControl.alerts.createFailureRatio=0.25",
      "computeControl.alerts.createMinimum=50",
      "computeControl.alerts.agentRestarts=4",
      "computeControl.alerts.refusedWakes=10",
    ]);
    const rules = alerts(tuned);
    expect(rules.has("OpenGeniComputeFleetFull")).toBe(false);
    expect(rules.get("OpenGeniComputeCreatesFailing")!.expr).toContain(") > 0.25");
    expect(rules.get("OpenGeniComputeCreatesFailing")!.expr).toContain(">= 50");
    expect(rules.get("OpenGeniComputeCreatesFailing")!.annotations.summary).toContain(
      "More than 25%",
    );
    expect(rules.get("OpenGeniComputeHostAgentRestarting")!.expr).toContain(">= 4");
    expect(rules.get("OpenGeniComputeHostRefusingWakes")!.expr).toContain(">= 10");
    const defaults = alerts(await render(enabled));
    expect(defaults.get("OpenGeniComputeFleetFull")!.expr).toContain(`< ${4096 * 1048576}`);
    expect(defaults.get("OpenGeniComputeCreatesFailing")!.annotations.summary).toContain(
      "More than 10%",
    );
  });
});
