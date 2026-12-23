import { expect, test } from "bun:test";
import {
  observeDatabasePool,
  TURN_WORKER_DATABASE_MAX_LIFETIME_SECONDS,
  TURN_WORKER_DATABASE_WARM_CONNECTIONS,
  workerDatabaseMaxLifetime,
  workerDatabaseWarmConnections,
} from "../src/database-pool";

test("the turn worker keeps warm connections by default; the control worker none", () => {
  expect(workerDatabaseWarmConnections("turn", {})).toBe(TURN_WORKER_DATABASE_WARM_CONNECTIONS);
  expect(TURN_WORKER_DATABASE_WARM_CONNECTIONS).toBe(8);
  expect(workerDatabaseWarmConnections("control", {})).toBe(0);
  expect(workerDatabaseWarmConnections("turn", { workerDatabaseWarmConnections: 0 })).toBe(0);
  expect(workerDatabaseWarmConnections("control", { workerDatabaseWarmConnections: 2 })).toBe(2);
});

test("the turn worker's connections live four hours by default; a configured lifetime wins", () => {
  expect(TURN_WORKER_DATABASE_MAX_LIFETIME_SECONDS).toBe(14_400);
  expect(workerDatabaseMaxLifetime("turn", {})).toEqual({ maxLifetimeSeconds: 14_400 });
  // The pool's own default.
  expect(workerDatabaseMaxLifetime("control", {})).toEqual({});
  for (const role of ["turn", "control"] as const) {
    for (const seconds of [0, 600]) {
      expect(workerDatabaseMaxLifetime(role, { databasePoolMaxLifetimeSeconds: seconds })).toEqual({
        maxLifetimeSeconds: seconds,
      });
    }
  }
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
