import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expandAlertAnnotations } from "./prometheus-alert-template";
import { testTool } from "./queue-demand-tooling";

// A p99 over fewer than 100 observations is just the slowest one, so a quiet
// deployment must not page on one slow write. These tests render the chart's
// real rules and drive them through promtool.

const scope = { namespace: "fixture", release: "fixture", environment: "production" };
const scopeLabels = 'namespace="fixture",release="fixture",environment="production"';
const appendHigh = "OpenGeniEventAppendLatencyHigh";
const appendCritical = "OpenGeniEventAppendLatencyCritical";
const publishHigh = "OpenGeniEventPublishLatencyHigh";
const ttftRegression = "OpenGeniModelProviderTtftRegression";
const minutes = 40;

// Match STREAM_IO_BUCKETS and MODEL_REQUEST_PRE_DISPATCH_BUCKETS in
// apps/worker/src/observability-metrics.ts.
const streamBuckets = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];
const preDispatchBuckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120];

type Input = { series: string; values: string };
/** Observations of one duration; `count(minute)` is the cumulative number seen. */
type Observations = { seconds: number; count: (minute: number) => number };

const steady = (seconds: number, perMinute: number): Observations => ({
  seconds,
  count: (minute) => perMinute * minute,
});
/** One observation, recorded between minute `after` and the next scrape. */
const once = (seconds: number, after: number): Observations => ({
  seconds,
  count: (minute) => (minute > after ? 1 : 0),
});
/** `perMinute` observations from minute `from` for `length` minutes. */
const burst = (seconds: number, perMinute: number, from: number, length: number): Observations => ({
  seconds,
  count: (minute) => perMinute * Math.min(Math.max(minute - from, 0), length),
});

function histogram(
  metric: string,
  buckets: number[],
  observations: Observations[],
  extraLabels = "",
): Input[] {
  const labels = `${scopeLabels}${extraLabels}`;
  const series = (bound: number) =>
    Array.from({ length: minutes + 1 }, (_, minute) =>
      observations
        .filter(({ seconds }) => seconds <= bound)
        .reduce((total, { count }) => total + count(minute), 0),
    ).join(" ");
  return [
    ...buckets.map((le) => ({
      series: `${metric}_bucket{${labels},le="${le}"}`,
      values: series(le),
    })),
    { series: `${metric}_bucket{${labels},le="+Inf"}`, values: series(Infinity) },
    { series: `${metric}_count{${labels}}`, values: series(Infinity) },
  ];
}

let helmBinary: string | undefined;
let promtoolBinary: string | undefined;
async function tools() {
  [helmBinary, promtoolBinary] = await Promise.all([testTool("helm"), testTool("promtool")]);
}

function renderRules(): any[] {
  const manifest = Bun.YAML.parse(
    execFileSync(
      helmBinary!,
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
  return manifest.spec.groups.flatMap((group: any) => group.rules);
}

function runPromtool(rules: any[], cases: any[]) {
  const directory = mkdtempSync(join(tmpdir(), "quantile-volume-guard-"));
  try {
    writeFileSync(
      join(directory, "rules.yaml"),
      Bun.YAML.stringify({ groups: [{ name: "fixture", labels: scope, rules }] }),
    );
    writeFileSync(
      join(directory, "tests.yaml"),
      Bun.YAML.stringify({ rule_files: ["rules.yaml"], evaluation_interval: "30s", tests: cases }),
    );
    const result = Bun.spawnSync([promtoolBinary!, "test", "rules", "tests.yaml"], {
      cwd: directory,
    });
    expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("streaming p99 alerts stay silent on low volume and fire on sustained slow traffic", async () => {
  await tools();
  const names = [appendHigh, appendCritical, publishHigh];
  const byName = new Map<string, any>(
    renderRules()
      .filter((rule: any) => names.includes(rule.alert))
      .map((rule: any) => [rule.alert, rule]),
  );
  expect([...byName.keys()].sort()).toEqual([...names].sort());
  const append = (observations: Observations[]) =>
    histogram("opengeni_session_event_append_seconds", streamBuckets, observations);
  const publish = (observations: Observations[]) =>
    histogram("opengeni_session_event_publish_seconds", streamBuckets, observations);
  // The unguarded p99 of each rule, so every quiet case also proves that the
  // volume guard (not an unremarkable p99) is what keeps it silent.
  const rawP99AboveThreshold = (alert: string) => {
    const metric = alert === publishHigh ? "publish" : "append";
    const window = alert === appendCritical ? "15m" : "10m";
    const threshold = { [appendHigh]: 1, [appendCritical]: 2, [publishHigh]: 0.5 }[alert];
    return `histogram_quantile(0.99, sum by (le) (rate(opengeni_session_event_${metric}_seconds_bucket{${scopeLabels}}[${window}]))) > bool ${threshold}`;
  };
  // The page is a sustained breach, and one breach pages once.
  expect(byName.get(appendCritical).for).toBe("10m");
  expect(byName.get(appendCritical).keep_firing_for).toBe("10m");

  const cases: any[] = [];
  const expected = (alertname: string, value: number) => ({
    exp_labels: { ...scope, ...byName.get(alertname).labels },
    exp_annotations: expandAlertAnnotations(byName.get(alertname).annotations, { value }),
  });
  function scenario(
    name: string,
    evalTime: string,
    inputs: Input[],
    firing: Record<string, number>,
    slowButQuiet: string[] = [],
  ) {
    cases.push({
      name,
      interval: "1m",
      input_series: inputs,
      alert_rule_test: names.map((alertname) => ({
        eval_time: evalTime,
        alertname,
        exp_alerts:
          firing[alertname] === undefined ? [] : [expected(alertname, firing[alertname]!)],
      })),
      promql_expr_test: slowButQuiet.flatMap((alertname) => [
        // The p99 really is above the threshold...
        {
          expr: rawP99AboveThreshold(alertname),
          eval_time: evalTime,
          exp_samples: [{ labels: "{}", value: 1 }],
        },
        // ...but the rule's condition does not hold.
        { expr: byName.get(alertname).expr, eval_time: evalTime, exp_samples: [] },
      ]),
    });
  }

  scenario(
    "one slow append and one slow publish among about 24 per 10 minutes stay silent",
    "25m",
    [...append([steady(0.04, 2.4), once(4, 22)]), ...publish([steady(0.004, 2.4), once(0.8, 22)])],
    {},
    names,
  );
  scenario(
    "25 appends per 10 minutes with one slow write in every 5 minutes stays silent",
    "30m",
    append([steady(0.04, 2.3), steady(2.4, 0.2)]),
    {},
    [appendHigh, appendCritical],
  );
  scenario(
    "sustained slow traffic just under 100 per window stays silent: 90 publishes in 10 minutes, 99 appends in 15",
    "30m",
    [
      ...append([steady(0.04, 5.94), steady(4, 0.66)]),
      ...publish([steady(0.004, 8.1), steady(0.8, 0.9)]),
    ],
    {},
    names,
  );
  scenario(
    "sustained slow appends at 300 per 10 minutes fire the warning and the critical tier",
    "30m",
    [...append([steady(0.04, 27), steady(4, 3)]), ...publish([steady(0.004, 30)])],
    { [appendHigh]: 4.75, [appendCritical]: 4.75 },
  );
  // Appends that already warn: 2% take 1.5s, so p99 is 1.75s.
  const warning = [steady(0.04, 29.4), steady(1.5, 0.6)];
  scenario(
    "slow appends held for 20 minutes on top of the warning page",
    "30m",
    append([...warning, burst(4, 1, 10, Infinity)]),
    { [appendHigh]: 4.225, [appendCritical]: 4.225 },
  );
  // A 4s append about every 5 minutes for 7 minutes lifts the 5-minute p99
  // past 2s (2.08s at 18m, after 5 minutes above it: a 5-minute window would
  // page), but the 15-minute p99 stays at 1.97s: a short burst never pages.
  cases.push({
    name: "a 7-minute burst past 2s on top of the warning does not page",
    interval: "1m",
    input_series: append([...warning, burst(4, 0.18, 10, 7)]),
    alert_rule_test: [
      { eval_time: "18m", alertname: appendCritical, exp_alerts: [] },
      { eval_time: "30m", alertname: appendCritical, exp_alerts: [] },
      { eval_time: "30m", alertname: appendHigh, exp_alerts: [expected(appendHigh, 1.75)] },
    ],
    promql_expr_test: [
      {
        expr: `histogram_quantile(0.99, sum by (le) (rate(opengeni_session_event_append_seconds_bucket{${scopeLabels}}[5m]))) > bool 2`,
        eval_time: "18m",
        exp_samples: [{ labels: "{}", value: 1 }],
      },
      {
        expr: rawP99AboveThreshold(appendCritical),
        eval_time: "18m",
        exp_samples: [{ labels: "{}", value: 0 }],
      },
    ],
  });
  scenario(
    "sustained slow publishes at 300 per 10 minutes fire",
    "30m",
    [...append([steady(0.04, 30)]), ...publish([steady(0.004, 27), steady(0.8, 3)])],
    { [publishHigh]: 0.95 },
  );
  scenario(
    "healthy traffic at volume stays silent",
    "30m",
    [...append([steady(0.04, 30)]), ...publish([steady(0.004, 30)])],
    {},
  );
  runPromtool(
    names.map((name) => byName.get(name)),
    cases,
  );
}, 180_000);

type ProviderSignal = {
  p90: number;
  baselineP90: number;
  requests: number;
  baselineRequests: number;
};

/**
 * The provider regression alert reads the chart's recording rules. Feed the
 * per-signal base records directly (their expressions are covered structurally)
 * and evaluate the real regression-signal records and alert over them.
 */
function providerSignals(
  provider: string,
  signals: { ttft: ProviderSignal; headers?: ProviderSignal },
): Input[] {
  const series = (family: "ttft" | "headers", signal: ProviderSignal): Input[] =>
    (
      [
        [`opengeni:model_provider_${family}_seconds:p90_30m`, signal.p90],
        [`opengeni:model_provider_${family}_seconds:p90_24h_baseline`, signal.baselineP90],
        [`opengeni:model_provider_${family}_requests:30m`, signal.requests],
        [`opengeni:model_provider_${family}_requests:24h_baseline`, signal.baselineRequests],
      ] as const
    ).map(([metric, value]) => ({
      series: `${metric}{${scopeLabels},provider="${provider}"}`,
      values: `${value}+0x${minutes}`,
    }));
  return [
    ...series("ttft", signals.ttft),
    ...(signals.headers ? series("headers", signals.headers) : []),
  ];
}

function providerRegressionRules() {
  const rules = renderRules();
  const alert = rules.find((item: any) => item.alert === ttftRegression);
  const signalRecords = rules.filter((item: any) =>
    String(item.record ?? "").startsWith("opengeni:model_provider_regression_signal_"),
  );
  expect(signalRecords).toHaveLength(4);
  return { alert, rules: [...signalRecords, alert] };
}

function providerAlert(
  alert: any,
  firing: { provider: string; signal: "headers" | "first_content"; value: number }[],
) {
  return {
    eval_time: "25m",
    alertname: ttftRegression,
    exp_alerts: firing.map(({ provider, signal, value }) => ({
      exp_labels: { ...scope, ...alert.labels, provider, signal },
      exp_annotations: expandAlertAnnotations(alert.annotations, {
        value,
        labels: { provider, signal },
      }),
    })),
  };
}

const flatHeaders: ProviderSignal = {
  p90: 1.5,
  baselineP90: 1.2,
  requests: 100,
  baselineRequests: 1000,
};
// First content at 4x its own baseline with plenty of requests.
const regressedContent: ProviderSignal = {
  p90: 20,
  baselineP90: 5,
  requests: 100,
  baselineRequests: 1000,
};

test("providers that report response start are judged on it, others on first content", async () => {
  await tools();
  const { alert, rules } = providerRegressionRules();
  runPromtool(rules, [
    {
      name: "a request-mix rise in first content with flat response start stays silent",
      interval: "1m",
      input_series: providerSignals("socket-provider", {
        ttft: regressedContent,
        headers: flatHeaders,
      }),
      alert_rule_test: [providerAlert(alert, [])],
      promql_expr_test: [
        {
          expr: `opengeni:model_provider_regression_signal_seconds:p90_30m{${scopeLabels}}`,
          eval_time: "25m",
          exp_samples: [
            {
              labels: `opengeni:model_provider_regression_signal_seconds:p90_30m{${scopeLabels},provider="socket-provider",signal="headers"}`,
              value: 1.5,
            },
          ],
        },
      ],
    },
    {
      name: "a response-start regression fires on the headers signal",
      interval: "1m",
      input_series: providerSignals("socket-provider", {
        ttft: { ...regressedContent, p90: 6 },
        headers: { ...flatHeaders, p90: 8 },
      }),
      alert_rule_test: [
        providerAlert(alert, [{ provider: "socket-provider", signal: "headers", value: 8 }]),
      ],
    },
    {
      name: "a provider without response start still fires on a first-content regression",
      interval: "1m",
      input_series: [
        ...providerSignals("content-provider", { ttft: regressedContent }),
        ...providerSignals("socket-provider", { ttft: regressedContent, headers: flatHeaders }),
      ],
      alert_rule_test: [
        providerAlert(alert, [
          { provider: "content-provider", signal: "first_content", value: 20 },
        ]),
      ],
    },
    {
      name: "a provider whose response start has no baseline yet waits for one on that signal",
      interval: "1m",
      // A provider that just started reporting it: headers in the window, an
      // empty headers baseline (no baseline quantile at all).
      input_series: providerSignals("socket-provider", {
        ttft: regressedContent,
        headers: { p90: 8, baselineP90: 0, requests: 100, baselineRequests: 0 },
      }).filter(
        (input) =>
          !input.series.startsWith("opengeni:model_provider_headers_seconds:p90_24h_baseline"),
      ),
      // With no headers baseline the provider is still judged on first content.
      alert_rule_test: [
        providerAlert(alert, [{ provider: "socket-provider", signal: "first_content", value: 20 }]),
      ],
    },
  ]);
}, 180_000);

test("one slow pre-dispatch request does not hide a provider TTFT regression", async () => {
  await tools();
  const { alert, rules } = providerRegressionRules();
  const provider = 'provider="fixture-provider"';
  const regressed = providerSignals("fixture-provider", { ttft: regressedContent });
  const preDispatch = (observations: Observations[]) =>
    histogram(
      "opengeni_model_request_pre_dispatch_seconds",
      preDispatchBuckets,
      observations,
      `,${provider}`,
    );
  const firing = [{ provider: "fixture-provider", signal: "first_content" as const, value: 20 }];
  runPromtool(rules, [
    {
      name: "a single slow pre-dispatch request among a few does not suppress the alert",
      interval: "1m",
      input_series: [...regressed, ...preDispatch([steady(0.1, 0.5), once(8, 15)])],
      alert_rule_test: [providerAlert(alert, firing)],
      promql_expr_test: [
        {
          expr: `histogram_quantile(0.95, sum by (le) (rate(opengeni_model_request_pre_dispatch_seconds_bucket{${scopeLabels}}[15m]))) > bool 2`,
          eval_time: "25m",
          exp_samples: [{ labels: "{}", value: 1 }],
        },
      ],
    },
    {
      name: "sustained slow pre-dispatch at volume still attributes the slowness to Opengeni",
      interval: "1m",
      input_series: [...regressed, ...preDispatch([steady(0.1, 2), steady(8, 0.5)])],
      alert_rule_test: [providerAlert(alert, [])],
    },
  ]);
}, 180_000);
