import { expect, test } from "bun:test";
import {
  NATS_SUBSCRIPTION_KINDS,
  NATS_SUBSCRIPTION_MESSAGE_DROP_REASONS,
  NATS_SUBSCRIPTION_MESSAGES_DROPPED_METRIC,
} from "@opengeni/events";
import { createObservability } from "@opengeni/observability";
import { observabilityEventBusOptions } from "../src/observability";

test("a dropped NATS message publishes its closed kind and reason, never its subject", async () => {
  const lines: string[] = [];
  const original = { log: console.log, warn: console.warn };
  console.log = console.warn = (line: string) => lines.push(line);
  const observability = createObservability(
    {
      observabilityStructuredLogs: true,
      observabilityMetricsEnabled: true,
      serviceName: "opengeni",
      environment: "test",
    } as never,
    { component: "api" },
  );
  const options = observabilityEventBusOptions(observability);
  try {
    for (const kind of NATS_SUBSCRIPTION_KINDS) {
      for (const reason of NATS_SUBSCRIPTION_MESSAGE_DROP_REASONS) {
        options.logger!.warn!("NATS subscription message dropped", {
          label: "private-label",
          subject: "ws.private.events",
          subscriptionKind: kind,
          reason,
        });
        options.onSubscriptionMessageDropped!({ kind, reason });
      }
    }
    options.logger!.warn!("NATS subscription message dropped", { subscriptionKind: "ws.private" });
  } finally {
    console.log = original.log;
    console.warn = original.warn;
  }
  const records = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(records.pop()).not.toHaveProperty("subscriptionKind");
  expect(records.map(({ subscriptionKind, reason }) => ({ subscriptionKind, reason }))).toEqual(
    NATS_SUBSCRIPTION_KINDS.flatMap((subscriptionKind) =>
      NATS_SUBSCRIPTION_MESSAGE_DROP_REASONS.map((reason) => ({ subscriptionKind, reason })),
    ),
  );
  expect(lines.join()).not.toContain("private");
  const metrics = await observability.prometheusMetrics();
  const samples = metrics
    .split("\n")
    .filter((line) => line.startsWith(`${NATS_SUBSCRIPTION_MESSAGES_DROPPED_METRIC}{`));
  expect(samples).toHaveLength(15);
});
