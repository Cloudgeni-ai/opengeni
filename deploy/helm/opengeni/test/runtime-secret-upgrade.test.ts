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
// chart required before (REQUIRED_BEFORE), once with the previous release's
// pods still running and once without live client Deployments. The upgrade
// must render, and every Secret and key a pod can't start without (env
// secretKeyRef, envFrom, Secret and projected volumes) must be one of those. A
// new key is fine when it is optional or the chart works without it until it
// exists (as NATS least privilege does, opengeni.natsLeastPrivilegeMissingKeys).
//
// Offline renders (helm template, Argo CD) can't see any Secret and are not
// covered: there the keys must exist first (docs/deployment.md).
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
    "opengeni-garage": ["GARAGE_ACCESS_KEY_ID", "GARAGE_SECRET_ACCESS_KEY", "garage.toml"],
    "opengeni-migrations": ["OPENGENI_MIGRATIONS_DATABASE_URL"],
    "opengeni-postgres": ["POSTGRES_PASSWORD"],
  },
  "external-nats": {
    "opengeni-runtime": [
      "OPENGENI_ARTIFACT_OUTBOX_DATABASE_URL",
      "OPENGENI_MIGRATIONS_DATABASE_URL",
    ],
  },
  "dispatcher-credentials": {
    "opengeni-runtime": [
      "OPENGENI_DATABASE_URL",
      "OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD",
      "OPENGENI_SELFHOSTED_NATS_CALLOUT_PUBLIC_KEY",
      "OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD",
      // The runtime Secret already has the new keys; the dispatcher's own Secret doesn't.
      "OPENGENI_NATS_API_PASSWORD",
      "OPENGENI_NATS_WORKER_PASSWORD",
      "OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD",
      "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED",
      "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_PUBLIC_KEY",
      "OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY",
    ],
    "opengeni-outbox": ["OPENGENI_ARTIFACT_OUTBOX_DATABASE_URL"],
    "opengeni-garage": ["GARAGE_ACCESS_KEY_ID", "GARAGE_SECRET_ACCESS_KEY", "garage.toml"],
    "opengeni-migrations": ["OPENGENI_MIGRATIONS_DATABASE_URL"],
    "opengeni-postgres": ["POSTGRES_PASSWORD"],
  },
};

// The chart's own NATS with auth callout and Connected Machines (staging's shape).
const SELF_HOST = [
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
];

const PROFILES: Record<string, string[]> = {
  "self-host": SELF_HOST,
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
  // The dispatcher reads its credentials from a Secret of its own.
  "dispatcher-credentials": [
    ...SELF_HOST,
    "--set",
    "artifactOutboxDispatcher.credentialsSecret=opengeni-outbox",
  ],
};

type KeyRef = { name?: string; key?: string; optional?: boolean };
type SecretSource = {
  name?: string;
  secretName?: string;
  optional?: boolean;
  items?: { key: string }[];
};

/**
 * Every Secret and key a rendered pod can't start without: "secret:key" for a
 * key, "secret:*" for the Secret itself.
 */
export function requiredSecretKeys(stdout: string): string[] {
  const found = new Set<string>();
  const source = (secret: SecretSource | undefined, name: string | undefined) => {
    if (!secret || !name || secret.optional === true) return;
    found.add(`${name}:*`);
    for (const item of secret.items ?? []) found.add(`${name}:${item.key}`);
  };
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const entry = node as {
      secretKeyRef?: KeyRef;
      secretRef?: SecretSource;
      secret?: SecretSource;
    };
    const ref = entry.secretKeyRef;
    if (ref?.name && ref.key && ref.optional !== true) found.add(`${ref.name}:${ref.key}`);
    // envFrom and projected volume sources name the Secret in `name`, Secret volumes in `secretName`.
    source(entry.secretRef, entry.secretRef?.name);
    source(entry.secret, entry.secret?.secretName ?? entry.secret?.name);
    for (const value of Object.values(node)) walk(value);
  };
  for (const manifest of parseManifests<{ kind: string; spec?: unknown }>(stdout)) {
    // Only what pods read; a Secret manifest or a ConfigMap is not a requirement.
    if (manifest.kind !== "Secret") walk(manifest.spec);
  }
  return [...found].sort();
}

/**
 * A previous release's client Deployment, rolled out: from before any of this
 * release's annotations, `marked` by a chart that stamped nats-least-privilege
 * on every client without checking any key, or `markedWithoutSigning` by one
 * that also stamped nats-control-keys without the signing key while
 * selfhosted.controlSignatures was false.
 */
function previousRelease(name: string, marks: "none" | "marked" | "markedWithoutSigning") {
  const annotations = {
    none: {},
    marked: {
      "opengeni.ai/nats-component-users": "true",
      "opengeni.ai/nats-least-privilege": "true",
    },
    markedWithoutSigning: {
      "opengeni.ai/nats-component-users": "true",
      "opengeni.ai/nats-control-keys": "true",
      "opengeni.ai/nats-least-privilege": "true",
    },
  }[marks];
  return {
    metadata: { name: `t-opengeni-${name}`, generation: 3 },
    spec: { template: { metadata: { annotations } } },
    status: { observedGeneration: 3, replicas: 2, updatedReplicas: 2, availableReplicas: 2 },
  };
}

// Profiles that charts before nats-control-keys could mark least privilege
// without any of its keys: they checked the keys only for the chart's own NATS.
const MARKED_WITHOUT_KEYS = new Set(["external-nats"]);

export async function checkUpgrade(chart: string = CHART) {
  const problems: string[] = [];
  for (const [profile, args] of Object.entries(PROFILES)) {
    const before = REQUIRED_BEFORE[profile]!;
    const allowed = new Set(
      Object.entries(before).flatMap(([secret, keys]) => [
        `${secret}:*`,
        ...keys.map((key) => `${secret}:${key}`),
      ]),
    );
    const clients = ["api", "worker-control", "worker-turns", "artifact-outbox-dispatcher"];
    const lives = [
      {
        label: "previous pods running",
        workloads: clients.map((name) => previousRelease(name, "none")),
      },
      { label: "no live client Deployments", workloads: [] },
    ];
    if (MARKED_WITHOUT_KEYS.has(profile)) {
      lives.push({
        label: "previous pods marked least privilege without its keys",
        workloads: clients.map((name) => previousRelease(name, "marked")),
      });
      lives.push({
        label: "previous pods marked while controlSignatures was false",
        workloads: clients.map((name) => previousRelease(name, "markedWithoutSigning")),
      });
    }
    for (const { label: state, workloads } of lives) {
      const { stdout, stderr, exitCode } = await helmTemplate(
        [...args, "--is-upgrade"],
        { workloads, secrets: before },
        chart,
      );
      const label = `${profile}, ${state}`;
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
