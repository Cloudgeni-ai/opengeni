import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseSync } from "oxc-parser";
import { createObservability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing";
import {
  countUnansweredQueries,
  observeDatabasePool,
  TURN_WORKER_DATABASE_WARM_CONNECTIONS,
  workerDatabaseWarmConnections,
} from "../src/database-pool";

test("the turn worker keeps warm connections by default; the control worker none", () => {
  expect(workerDatabaseWarmConnections("turn", {})).toBe(TURN_WORKER_DATABASE_WARM_CONNECTIONS);
  expect(TURN_WORKER_DATABASE_WARM_CONNECTIONS).toBe(8);
  expect(workerDatabaseWarmConnections("control", {})).toBe(0);
  expect(workerDatabaseWarmConnections("turn", { workerDatabaseWarmConnections: 0 })).toBe(0);
  expect(workerDatabaseWarmConnections("control", { workerDatabaseWarmConnections: 2 })).toBe(2);
});

/** Each `createDb` call's `max` option in a worker source file, as written. */
function poolMaxima(path: string): (string | undefined)[] {
  const text = readFileSync(new URL(path, import.meta.url), "utf8");
  const maxima: (string | undefined)[] = [];
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) return value.forEach(visit);
    const node = value as any;
    if (node.type === "CallExpression" && node.callee.name === "createDb") {
      const max = node.arguments[1].properties.find((option: any) => option.key?.name === "max");
      maxima.push(max && text.slice(max.value.start, max.value.end));
    }
    Object.values(node).forEach(visit);
  };
  const parsed = parseSync(path, text);
  expect(parsed.errors).toEqual([]);
  visit(parsed.program);
  return maxima;
}

test("the configured maximum sizes the worker's pool, and readiness keeps its own connection", () => {
  expect(poolMaxima("../src/index.ts")).toEqual(["settings.workerDatabasePoolMax", "1"]);
  expect(poolMaxima("../src/activity-services.ts")).toEqual(["settings.workerDatabasePoolMax"]);
});

test("pool observations become counters and histograms in seconds", () => {
  const counters: unknown[] = [];
  const histograms: { name: string; labels?: Record<string, string>; value: number }[] = [];
  const observe = observeDatabasePool(
    {
      incrementCounter: (input) => counters.push(input),
      observeHistogram: (input) => histograms.push(input),
    },
    "worker",
  );
  observe({ kind: "connection_opened", durationMs: 40 });
  observe({ kind: "transaction_admission", outcome: "completed", durationMs: 2 });
  observe({ kind: "transaction_admission", outcome: "failed", durationMs: 1_500 });
  expect(counters).toEqual([
    expect.objectContaining({
      name: "opengeni_database_pool_connections_opened_total",
      labels: { pool: "worker" },
    }),
  ]);
  expect(histograms.map(({ name, labels, value }) => ({ name, labels, value }))).toEqual([
    {
      name: "opengeni_database_pool_connection_open_seconds",
      labels: { pool: "worker" },
      value: 0.04,
    },
    {
      name: "opengeni_database_pool_transaction_admission_seconds",
      labels: { pool: "worker", outcome: "completed" },
      value: 0.002,
    },
    {
      name: "opengeni_database_pool_transaction_admission_seconds",
      labels: { pool: "worker", outcome: "failed" },
      value: 1.5,
    },
  ]);
});

test("the waiting gauge rises per queued transaction and falls on its admission", () => {
  const gauge: number[] = [];
  const observe = observeDatabasePool(
    {
      incrementCounter: () => {},
      observeHistogram: () => {},
      incrementGauge: (input) => {
        expect(input).toMatchObject({
          name: "opengeni_database_pool_transactions_waiting",
          labels: { pool: "api" },
        });
        gauge.push(input.amount ?? 1);
      },
    },
    "api",
  );
  observe({ kind: "transaction_waiting" });
  observe({ kind: "transaction_waiting" });
  observe({ kind: "transaction_admission", outcome: "completed", durationMs: 2 });
  observe({ kind: "connection_opened", durationMs: 40 });
  // A wedged pool admits nothing, so its waiting count stays up.
  expect(gauge.reduce((sum, amount) => sum + amount, 0)).toBe(1);
  observe({ kind: "transaction_admission", outcome: "failed", durationMs: 1_500 });
  expect(gauge.reduce((sum, amount) => sum + amount, 0)).toBe(0);
});

test("queries without an answer are counted only when that is turned on", async () => {
  const on = { databaseUnansweredQueryCheckEnabled: true };
  const observability = createObservability(testSettings(), { component: "worker" });
  const series = async () =>
    (await observability.prometheusMetrics())
      .split("\n")
      .filter((line) => line.startsWith("opengeni_database_unanswered_queries_total{"))
      .map((line) => [line.match(/outcome="(\w+)"/)?.[1], Number(line.split(" ").at(-1))]);

  expect(countUnansweredQueries(testSettings(), observability, "worker")).toEqual({});
  expect(countUnansweredQueries(on, undefined, "worker")).toEqual({});
  expect(countUnansweredQueries(on, {}, "worker")).toEqual({});
  expect(await series()).toEqual([]);

  const { unansweredQueries } = countUnansweredQueries(on, observability, "worker");
  expect(Object.fromEntries(await series())).toEqual({ still_running: 0, gone: 0, unknown: 0 });
  unansweredQueries!.counted("gone");
  expect(Object.fromEntries(await series())).toEqual({ still_running: 0, gone: 1, unknown: 0 });
});

test("a check that stops says why", () => {
  const warnings: string[] = [];
  const { unansweredQueries } = countUnansweredQueries(
    { databaseUnansweredQueryCheckEnabled: true },
    { incrementCounter: () => {}, warn: (message) => warnings.push(message) },
    "worker",
  );
  unansweredQueries!.stopped!("pooler");
  expect(warnings).toEqual([expect.stringContaining("connections go through a pooler")]);
});
