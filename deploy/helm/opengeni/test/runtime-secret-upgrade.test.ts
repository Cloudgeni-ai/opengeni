import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { CHART, helmTemplate, parseManifests } from "./live-render";

// A chart upgrade must never require a Secret key an existing deployment does
// not have. Operators (and opengeni-ops for Opengeni's own environments)
// provision keys separately from chart releases, so a chart that newly
// requires one fails `helm upgrade` everywhere at once: #8639 did, and staging
// could not deploy until its runtime Secret was patched by hand.
//
// Each profile is upgraded from a release whose Secrets hold only what the
// chart required before (REQUIRED_BEFORE), with the previous release's pods
// still running and in an offline render. The upgrade must render, and every
// key a pod can't start without must be one of those. A new key is fine when
// it is optional or the chart works without it until it exists (as NATS least
// privilege does, opengeni.natsLeastPrivilegeMissingKeys).
//
// Add to REQUIRED_BEFORE only after every deployment provides the key, for
// Opengeni's own environments through opengeni-ops; never in the change that
// starts requiring it.
const REQUIRED_BEFORE: Record<string, Record<string, string[]>> = {
  "self-host": {
    "opengeni-runtime": [
      "OPENGENI_ARTIFACT_OUTBOX_DATABASE_URL",
      "OPENGENI_DATABASE_URL",
      "OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD",
      "OPENGENI_SELFHOSTED_NATS_CALLOUT_PUBLIC_KEY",
      "OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD",
    ],
    "opengeni-garage": ["GARAGE_ACCESS_KEY_ID", "GARAGE_SECRET_ACCESS_KEY"],
    "opengeni-migrations": ["OPENGENI_MIGRATIONS_DATABASE_URL"],
    "opengeni-postgres": ["POSTGRES_PASSWORD"],
  },
  "external-nats": {
    "opengeni-runtime": [
      "OPENGENI_ARTIFACT_OUTBOX_DATABASE_URL",
      "OPENGENI_MIGRATIONS_DATABASE_URL",
    ],
  },
};

const PROFILES: Record<string, string[]> = {
  // The chart's own NATS with auth callout and Connected Machines (staging's shape).
  "self-host": [
    "-f",
    resolve(CHART, "values.single-node.example.yaml"),
    "-f",
    resolve(CHART, "values.self-host.yaml"),
    "--set",
    "publicUrl=https://opengeni.example.com/",
    "--set",
    "config.OPENGENI_ALLOWED_USER_EMAILS=admin@example.com",
    "--set",
    "artifactOutboxDispatcher.enabled=true",
    "--set",
    "generatedSecrets.enabled=false",
  ],
  // External NATS with Connected Machines (production's shape).
  "external-nats": [
    "--set",
    "nats.enabled=false",
    "--set",
    "config.OPENGENI_NATS_URL=nats://nats.example.com:4222",
    "--set",
    "selfhosted.enabled=true",
    "--set",
    "selfhosted.natsUrl=wss://nats.example.com",
    "--set",
    "artifactOutboxDispatcher.enabled=true",
  ],
};

type Ref = { name: string; key: string; optional?: boolean };

/** Every secretKeyRef a rendered pod can't start without, as "secret:key". */
function requiredSecretKeys(stdout: string): string[] {
  const found = new Set<string>();
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const ref = (node as { secretKeyRef?: Ref }).secretKeyRef;
    if (ref && ref.optional !== true) found.add(`${ref.name}:${ref.key}`);
    for (const value of Object.values(node)) walk(value);
  };
  for (const manifest of parseManifests<{ kind: string }>(stdout)) walk(manifest);
  return [...found].sort();
}

/** A previous release's client Deployment, rolled out, from before any of this release's annotations. */
function previousRelease(name: string) {
  return {
    metadata: { name: `t-opengeni-${name}`, generation: 3 },
    spec: { template: { metadata: { annotations: {} } } },
    status: { observedGeneration: 3, replicas: 2, updatedReplicas: 2, availableReplicas: 2 },
  };
}

export async function checkUpgrade(chart: string = CHART) {
  const problems: string[] = [];
  for (const [profile, args] of Object.entries(PROFILES)) {
    const before = REQUIRED_BEFORE[profile]!;
    const allowed = new Set(
      Object.entries(before).flatMap(([secret, keys]) => keys.map((key) => `${secret}:${key}`)),
    );
    const workloads = ["api", "worker-control", "worker-turns", "artifact-outbox-dispatcher"].map(
      previousRelease,
    );
    for (const live of [{ workloads }, { workloads: [] }]) {
      const { stdout, stderr, exitCode } = await helmTemplate(
        [...args, "--is-upgrade"],
        { ...live, secretKeys: before["opengeni-runtime"] },
        chart,
      );
      const label = `${profile}, ${live.workloads.length ? "previous pods running" : "no live pods"}`;
      if (exitCode !== 0) {
        problems.push(`${label}: upgrade fails: ${stderr.trim()}`);
        continue;
      }
      for (const key of requiredSecretKeys(stdout)) {
        if (!allowed.has(key)) problems.push(`${label}: pods now require ${key}`);
      }
    }
  }
  return problems;
}

describe("chart upgrades never require Secret keys a deployment lacks", () => {
  test("each profile upgrades from what the chart required before", async () => {
    expect(await checkUpgrade()).toEqual([]);
  });
});
