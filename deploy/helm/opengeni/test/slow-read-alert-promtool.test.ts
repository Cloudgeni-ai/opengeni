import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expandAlertAnnotations } from "./prometheus-alert-template";
import { testTool } from "./queue-demand-tooling";

const alertname = "OpenGeniApiReadsOverTenSeconds";
const cards = "/v1/decision-cards";

async function renderRule() {
  const [helm, promtool] = await Promise.all([testTool("helm"), testTool("promtool")]);
  const manifest = Bun.YAML.parse(
    execFileSync(
      helm,
      [
        "template",
        "fixture",
        resolve(import.meta.dir, ".."),
        "--namespace",
        "fixture",
        "--api-versions",
        "monitoring.coreos.com/v1",
        "--set",
        "observability.prometheusRule.enabled=true",
        "--show-only",
        "templates/prometheusrule.yaml",
      ],
      { encoding: "utf8" },
    ),
  ) as any;
  const group = manifest.spec.groups.find((candidate: any) =>
    candidate.rules.some((rule: any) => rule.alert === alertname),
  );
  const rule = group.rules.find((candidate: any) => candidate.alert === alertname);
  return { promtool, group: { ...group, rules: [rule] }, rule };
}

test("a route with three reads over 10 seconds in 30 minutes warns, however good its p95 is", async () => {
  const { promtool, group, rule } = await renderRule();
  // One sample a minute. `all` and `within` count every read and those that
  // took at most 10 seconds.
  const reads = (
    route: string,
    all: string,
    within: string,
    { pod = "api-a", method = "GET", component = "api" } = {},
  ) => {
    const labels = `namespace="fixture",release="fixture",environment="${group.labels.environment}",component="${component}",method="${method}",route="${route}",pod="${pod}"`;
    return [
      { series: `opengeni_http_request_duration_seconds_count{${labels}}`, values: all },
      {
        series: `opengeni_http_request_duration_seconds_bucket{${labels},le="10"}`,
        values: within,
      },
    ];
  };
  const quiet = (minutes: number) => ({ eval_time: `${minutes}m`, alertname, exp_alerts: [] });
  const fires = (minutes: number, ...found: [route: string, slow: number][]) => ({
    eval_time: `${minutes}m`,
    alertname,
    exp_alerts: found.map(([route, value]) => ({
      exp_labels: {
        ...group.labels,
        ...rule.labels,
        namespace: "fixture",
        release: "fixture",
        route,
      },
      exp_annotations: expandAlertAnnotations(rule.annotations, { value, labels: { route } }),
    })),
  });
  const tests = [
    {
      // Three slow reads at minute 40 among 100 fast ones a minute.
      name: "three slow reads among thousands of fast ones",
      input_series: reads(cards, "0+100x39 4003+100x180", "0+100x39 4000+100x180"),
      alert_rule_test: [quiet(39), fires(43, [cards, 3]), fires(140, [cards, 3]), quiet(150)],
    },
    {
      // Slow at minute 40 and again at 130, with an hour's quiet between them.
      name: "a cause that pauses for an hour stays one alert",
      input_series: reads(cards, "1+0x39 5+0x89 9+0x60", "1+0x190"),
      alert_rule_test: [
        fires(43, [cards, 4]),
        fires(100, [cards, 4]),
        fires(129, [cards, 4]),
        fires(133, [cards, 4]),
      ],
    },
    {
      // The first two samples of a new pod: `increase()` stretches 2 to 4.
      name: "two slow reads right after a pod starts do not warn",
      input_series: reads(cards, "_x39 1 3+0x40", "_x39 1 1+0x40"),
      alert_rule_test: [40, 41, 42, 43, 44, 60].map(quiet),
    },
    {
      name: "slow reads on different pods count together",
      input_series: [
        ...reads(cards, "1+0x39 3+0x40", "1+0x80", { pod: "api-a" }),
        ...reads(cards, "1+0x39 2+0x40", "1+0x80", { pod: "api-b" }),
      ],
      alert_rule_test: [quiet(39), fires(43, [cards, 3])],
    },
    {
      name: "two slow reads, or three spread over an hour, are too few",
      input_series: [
        ...reads(cards, "1+0x39 3+0x60", "1+0x100"),
        ...reads("/v1/inbox", "1+0x19 2+0x24 3+0x24 4+0x24", "1+0x100"),
      ],
      alert_rule_test: [quiet(42), quiet(60), quiet(75)],
    },
    {
      name: "slow reads of different routes are not added up",
      input_series: [
        ...reads(cards, "1+0x39 3+0x40", "1+0x80"),
        ...reads("/v1/inbox", "1+0x39 3+0x40", "1+0x80"),
      ],
      alert_rule_test: [quiet(42), quiet(60)],
    },
    {
      name: "each slow route is named",
      input_series: [
        ...reads(cards, "1+0x39 5+0x40", "1+0x80"),
        ...reads("/v1/workspaces/:workspaceId/browser-sessions", "1+0x39 4+0x40", "1+0x80"),
      ],
      alert_rule_test: [fires(43, [cards, 4], ["/v1/workspaces/:workspaceId/browser-sessions", 3])],
    },
    {
      name: "what waits on purpose stays out, and so do writes",
      input_series: [
        ...[
          "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/targets/:targetId/screenshot",
          "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/observation",
          "/v1/workspaces/:workspaceId/sessions/:id/events/stream",
          "/v1/workspaces/:workspaceId/sessions/:id/stream-capabilities",
          "/v1/workspaces/:workspaceId/mcp",
          "/v1/workspaces/:workspaceId/mcp/docs",
          "/v1/workspaces/:workspaceId/recordings/:recordingId/transcripts",
          "/v1/workspaces/:workspaceId/codemode/catalog",
        ].flatMap((route) => reads(route, "1+0x39 60+0x40", "1+0x80")),
        ...reads(cards, "1+0x39 60+0x40", "1+0x80", { method: "POST" }),
        ...reads(cards, "1+0x39 60+0x40", "1+0x80", { component: "worker" }),
      ],
      alert_rule_test: [quiet(42), quiet(60)],
    },
  ].map((each) => ({ interval: "1m", ...each }));
  // Prometheus 3 stores the "10" bucket as le="10.0"; Prometheus 2 keeps le="10".
  const bothBounds = ["10", "10.0"].flatMap((bound) =>
    tests.map((each) => ({
      ...each,
      name: `${each.name} (le="${bound}")`,
      input_series: each.input_series.map((input) => ({
        ...input,
        series: input.series.replace('le="10"', `le="${bound}"`),
      })),
    })),
  );
  const directory = mkdtempSync(join(tmpdir(), "slow-read-alert-"));
  try {
    writeFileSync(join(directory, "rules.yaml"), Bun.YAML.stringify({ groups: [group] }));
    writeFileSync(
      join(directory, "tests.yaml"),
      Bun.YAML.stringify({
        rule_files: ["rules.yaml"],
        evaluation_interval: "1m",
        tests: bothBounds,
      }),
    );
    const result = Bun.spawnSync([promtool, "test", "rules", "tests.yaml"], { cwd: directory });
    expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 180_000);
