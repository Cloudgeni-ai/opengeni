import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expandAlertAnnotations } from "./prometheus-alert-template";
import { testTool } from "./queue-demand-tooling";

const scope = { namespace: "fixture", release: "fixture", environment: "production" };
const METRIC = "opengeni_mcp_tool_calls_by_group_total";

type Calls = {
  server: string;
  chat: string;
  result: "ok" | "server_fault" | "tool_error" | "auth_needed";
  /** Two workers count the same chat when its turns move between them. */
  pod?: string;
  values: string;
};
const series = ({ server, chat, result, pod = "worker-0", values }: Calls) => ({
  series: `${METRIC}{namespace="fixture",release="fixture",environment="production",pod="${pod}",server_group="${server}",chat_group="${chat}",result="${result}"}`,
  values,
});
const chats = (count: number, first = 0) =>
  Array.from({ length: count }, (_, index) => String(first + index).padStart(2, "0"));
/** Each worker creates every series at zero, so a quiet server's are there too. */
const zero = (server: string, groups: string[]) =>
  groups.flatMap((chat) =>
    (["ok", "server_fault", "tool_error", "auth_needed"] as const).map((result) =>
      series({ server, chat, result, pod: "worker-1", values: "0x40" }),
    ),
  );
const steady = (
  server: string,
  groups: string[],
  ok: number,
  failed = 0,
  result: Calls["result"] = "server_fault",
) =>
  groups.flatMap((chat) => [
    ...(ok ? [series({ server, chat, result: "ok", values: `0+${ok}x40` })] : []),
    ...(failed ? [series({ server, chat, result, values: `0+${failed}x40` })] : []),
  ]);
/** What a plain share of all calls would say. */
const plainShare = `sum(increase(${METRIC}{result!="ok"}[10m])) / sum(increase(${METRIC}[10m])) > bool 0.2`;

test("one chat in a loop never fires; a tool server's outage does, however few chats use it", async () => {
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
  const rules = manifest.spec.groups
    .flatMap((group: any) => group.rules)
    .filter((rule: any) =>
      ["OpenGeniMcpToolFailureRatio", "OpenGeniMcpToolServerFailing"].includes(rule.alert),
    );
  expect(rules).toHaveLength(2);
  const [ratio, server] = rules;
  const quiet = {
    expr: 'count(ALERTS{alertname=~"OpenGeniMcpTool.*"})',
    exp_samples: [],
  };
  // Pending counts too: these must not even start the wait.
  const quietThroughout = Array.from({ length: 36 }, (_, minute) => ({
    ...quiet,
    eval_time: `${minute + 1}m`,
  }));
  const fires = (rule: any, value: number, labels: Record<string, string> = {}) => ({
    eval_time: "22m",
    alertname: rule.alert,
    exp_alerts: [
      {
        exp_labels: { ...scope, ...labels, ...rule.labels },
        exp_annotations: expandAlertAnnotations(rule.annotations, { value, labels }),
      },
    ],
  });
  const silent = (rule: any) => ({ eval_time: "22m", alertname: rule.alert, exp_alerts: [] });

  const tests = [
    {
      name: "a chat that makes 1,437 failing calls in two minutes, beside 290 good calls per 10 minutes",
      input_series: [
        ...steady("opengeni", chats(8), 3),
        series({
          server: "opengeni",
          chat: "03",
          result: "server_fault",
          values: "0x9 700 1437x29",
        }),
        // An ordinary failure or two elsewhere doesn't tip it over.
        series({ server: "opengeni", chat: "05", result: "server_fault", values: "0x9 1x30" }),
        series({ server: "external-04", chat: "06", result: "server_fault", values: "0x11 1x28" }),
      ],
      promql_expr_test: [
        { expr: plainShare, eval_time: "15m", exp_samples: [{ labels: "{}", value: 1 }] },
        ...quietThroughout,
      ],
    },
    {
      name: "a chat that makes 1,590 failing calls, beside 1,000 good calls per 10 minutes",
      input_series: [
        ...steady("opengeni", chats(16), 6),
        series({ server: "opengeni", chat: "11", result: "server_fault", values: "0x9 1590x30" }),
      ],
      promql_expr_test: [
        { expr: plainShare, eval_time: "15m", exp_samples: [{ labels: "{}", value: 1 }] },
        ...quietThroughout,
      ],
    },
    {
      name: "a chat that fails all the time on several servers and workers, with nobody else about",
      input_series: ["worker-0", "worker-1"].flatMap((pod) =>
        ["opengeni", "external-00", "external-09"].map((group) =>
          series({ server: group, chat: "02", result: "server_fault", pod, values: "0+500x40" }),
        ),
      ),
      promql_expr_test: quietThroughout,
    },
    {
      // Three failed calls each, once: a hundredth of a percent of all calls.
      name: "a server only two chats use goes down while everything else works",
      input_series: [
        ...steady("opengeni", chats(16), 30),
        ...zero("external-07", chats(16)),
        series({
          server: "external-07",
          chat: "04",
          result: "server_fault",
          values: "0x14 1 2 3x23",
        }),
        series({
          server: "external-07",
          chat: "12",
          result: "server_fault",
          values: "0x15 1 3x23",
        }),
      ],
      alert_rule_test: [silent(ratio), fires(server, 2, { server_group: "external-07" })],
    },
    {
      name: "a healthy server that others use in the same group doesn't hide it",
      input_series: [
        ...steady("external-07", chats(8, 6), 20),
        ...steady("external-07", ["01", "02"], 0, 1),
      ],
      alert_rule_test: [silent(ratio), fires(server, 2, { server_group: "external-07" })],
    },
    {
      name: "a server that fails one call in each of several chats",
      input_series: [
        ...zero("external-07", chats(16)),
        ...chats(4).map((chat) =>
          series({ server: "external-07", chat, result: "server_fault", values: "0x14 1x25" }),
        ),
      ],
      alert_rule_test: [fires(server, 4, { server_group: "external-07" })],
    },
    {
      name: "Opengeni's own server failing a third of every chat's calls",
      input_series: steady("opengeni", chats(10), 2, 1),
      alert_rule_test: [fires(ratio, 1 / 3), silent(server)],
    },
    {
      name: "Opengeni's own server down",
      input_series: steady("opengeni", chats(5), 0, 2),
      alert_rule_test: [fires(ratio, 1), fires(server, 5, { server_group: "opengeni" })],
    },
    {
      // A connector's own 404 isn't counted at all; an external server's plain
      // error is, and says nothing about the cause.
      name: "two chats that each ask a healthy server for something wrong a few times",
      input_series: [
        ...steady("opengeni", chats(16), 30),
        ...zero("external-07", chats(16)),
        ...zero("external-08", chats(16)),
        ...["04", "12"].flatMap((chat) => [
          series({ server: "external-07", chat, result: "tool_error", values: "0x14 1 2 9x23" }),
          series({ server: "external-08", chat, result: "tool_error", values: "0x14 1 2x24" }),
          series({ server: "external-08", chat, result: "ok", values: "0x14 1x25" }),
        ]),
      ],
      promql_expr_test: quietThroughout,
    },
    {
      name: "accounts that must be connected again",
      input_series: [
        ...steady("opengeni", chats(16), 30),
        ...steady("external-07", chats(6), 0, 3, "auth_needed"),
      ],
      promql_expr_test: quietThroughout,
    },
    {
      name: "a server whose tools only return errors, in three chats",
      input_series: [
        ...steady("opengeni", chats(16), 30),
        ...zero("external-07", chats(16)),
        ...chats(3).map((chat) =>
          series({ server: "external-07", chat, result: "tool_error", values: "0x13 1 2 3x24" }),
        ),
      ],
      alert_rule_test: [silent(ratio), fires(server, 3, { server_group: "external-07" })],
    },
    {
      // The loop's chat also has good calls, so another chat's share is higher.
      name: "a loop beside another chat whose five calls all failed, with few chats active",
      input_series: [
        ...steady("opengeni", chats(4), 3),
        series({
          server: "opengeni",
          chat: "03",
          result: "tool_error",
          values: "0x14 700 1437x24",
        }),
        series({ server: "opengeni", chat: "07", result: "tool_error", values: "0x14 5x25" }),
      ],
      promql_expr_test: quietThroughout,
    },
    {
      name: "two chats with one unanswered call each",
      input_series: [
        ...zero("external-07", chats(16)),
        ...["04", "12"].map((chat) =>
          series({ server: "external-07", chat, result: "server_fault", values: "0x14 1x25" }),
        ),
      ],
      promql_expr_test: quietThroughout,
    },
    {
      name: "failures in two of every five chats' calls",
      input_series: [
        ...steady("opengeni", chats(6), 3),
        ...steady("opengeni", chats(4, 6), 0, 3, "tool_error"),
      ],
      alert_rule_test: [fires(ratio, 0.25), fires(server, 4, { server_group: "opengeni" })],
    },
    {
      name: "a single failed call here and there",
      input_series: [
        ...steady("opengeni", chats(6), 5),
        series({ server: "opengeni", chat: "00", result: "server_fault", values: "0x9 1x30" }),
        series({ server: "external-01", chat: "01", result: "server_fault", values: "0x9 1x30" }),
        series({ server: "external-01", chat: "02", result: "server_fault", values: "0x10 1x29" }),
      ],
      promql_expr_test: quietThroughout,
    },
  ].map((entry) => ({ interval: "1m", ...entry }));

  const directory = mkdtempSync(join(tmpdir(), "mcp-tool-alert-"));
  try {
    writeFileSync(
      join(directory, "rules.yaml"),
      Bun.YAML.stringify({ groups: [{ name: "fixture", labels: scope, rules }] }),
    );
    writeFileSync(
      join(directory, "tests.yaml"),
      Bun.YAML.stringify({ rule_files: ["rules.yaml"], evaluation_interval: "30s", tests }),
    );
    const result = Bun.spawnSync([promtool, "test", "rules", "tests.yaml"], { cwd: directory });
    expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 180_000);
