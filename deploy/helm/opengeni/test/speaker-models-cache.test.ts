import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expandAlertAnnotations } from "./prometheus-alert-template";
import { testTool } from "./queue-demand-tooling";

// A control worker whose image has no baked speaker models fetches them into a
// size-limited cache volume (docs/recordings.md#speaker-models-in-the-worker-image).

type Manifest = { kind: string; metadata: { name: string }; spec?: any };

const chart = resolve(import.meta.dir, "..");

async function render(args: string[] = []): Promise<Manifest[]> {
  const helm = await testTool("helm");
  const output = execFileSync(
    helm,
    ["template", "fixture", chart, "--namespace", "fixture", ...args],
    {
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  return output
    .split(/^---\s*$/mu)
    .map((document) => Bun.YAML.parse(document) as Manifest)
    .filter((manifest) => manifest && typeof manifest.kind === "string");
}

function deployment(manifests: Manifest[], name: string) {
  const found = manifests.find(
    (manifest) => manifest.kind === "Deployment" && manifest.metadata.name === name,
  );
  if (!found) throw new Error(`missing Deployment ${name}`);
  return found.spec.template.spec;
}

describe("the control worker's speaker models cache", () => {
  test("is a size-limited volume at the image's cache directory, with matching ephemeral storage", async () => {
    const manifests = await render();
    const pod = deployment(manifests, "fixture-opengeni-worker-control");
    const container = pod.containers[0];
    const values = Bun.YAML.parse(readFileSync(join(chart, "values.yaml"), "utf8")) as any;
    const cache = values.worker.control.speakerModelsCache;
    expect(pod.volumes).toContainEqual({
      name: "speaker-models-cache",
      emptyDir: { sizeLimit: "2Gi" },
    });
    expect(container.volumeMounts).toContainEqual({
      name: "speaker-models-cache",
      mountPath: cache.mountPath,
    });
    expect(container.env).toContainEqual({
      name: "OPENGENI_RECORDING_SPEAKER_MODELS_CACHE_DIR",
      value: cache.mountPath,
    });
    // Only the cache's request is added; every other resource stays the default.
    expect(container.resources).toEqual({
      requests: { ...values.worker.control.resources.requests, "ephemeral-storage": "2Gi" },
      limits: values.worker.control.resources.limits,
    });
    // The image's own cache directory, so a worker outside the chart uses the same path.
    const dockerfile = readFileSync(resolve(chart, "../../../docker/opengeni.Dockerfile"), "utf8");
    expect(dockerfile).toContain(
      `OPENGENI_RECORDING_SPEAKER_MODELS_CACHE_DIR=${cache.mountPath} \\\n`,
    );
    expect(dockerfile).toContain(`-m 0755 /out-models${cache.mountPath} \\\n`);

    // Turn workers never fetch: no cache, and their resources are unchanged.
    const turns = deployment(manifests, "fixture-opengeni-worker-turns");
    expect(JSON.stringify(turns)).not.toContain("speaker-models");
    expect(turns.containers[0].resources).toEqual(values.worker.turns.resources);
  });

  test("keeps an operator's own ephemeral-storage request, and can be turned off", async () => {
    const own = deployment(
      await render([
        "--set",
        "worker.control.resources.requests.ephemeral-storage=3Gi",
        "--set",
        "worker.control.speakerModelsCache.sizeLimit=4Gi",
      ]),
      "fixture-opengeni-worker-control",
    );
    expect(own.containers[0].resources.requests["ephemeral-storage"]).toBe("3Gi");
    expect(own.volumes).toContainEqual({
      name: "speaker-models-cache",
      emptyDir: { sizeLimit: "4Gi" },
    });

    // An operator's own limit alone: no request above it, which Kubernetes refuses.
    const limited = deployment(
      await render(["--set", "worker.control.resources.limits.ephemeral-storage=512Mi"]),
      "fixture-opengeni-worker-control",
    );
    expect(limited.containers[0].resources.limits["ephemeral-storage"]).toBe("512Mi");
    expect(limited.containers[0].resources.requests["ephemeral-storage"]).toBeUndefined();

    // The single-node profile partitions no resources: the cache adds none either.
    const single = deployment(
      await render(["-f", resolve(chart, "values.single-node.example.yaml")]),
      "fixture-opengeni-worker-control",
    );
    expect(single.containers[0].resources).toBeUndefined();
    expect(single.volumes).toContainEqual({
      name: "speaker-models-cache",
      emptyDir: { sizeLimit: "2Gi" },
    });

    const off = deployment(
      await render(["--set", "worker.control.speakerModelsCache.enabled=false"]),
      "fixture-opengeni-worker-control",
    );
    expect(JSON.stringify(off)).not.toContain("speaker-models");
    expect(off.containers[0].resources.requests["ephemeral-storage"]).toBeUndefined();
  });
});

describe("the control worker's speaker models egress", () => {
  const policyName = "fixture-opengeni-worker-control-speaker-models";
  const egressOn = [
    "--set",
    "networkPolicy.enabled=true",
    "--set",
    "networkPolicy.egress.enabled=true",
  ];

  test("adds HTTPS to the registry's addresses for control workers only, when egress is restricted", async () => {
    const manifests = await render(egressOn);
    const policy = manifests.find(
      (manifest) => manifest.kind === "NetworkPolicy" && manifest.metadata.name === policyName,
    );
    expect(policy).toBeDefined();
    expect(policy!.spec.podSelector.matchLabels["opengeni.ai/worker-role"]).toBe("control");
    expect(policy!.spec.policyTypes).toEqual(["Egress"]);
    expect(policy!.spec.ingress).toBeUndefined();
    const [rule, ...others] = policy!.spec.egress;
    expect(others).toEqual([]);
    expect(rule.ports).toEqual([{ protocol: "TCP", port: 443 }]);
    const cidrs = rule.to.map((peer: any) => peer.ipBlock.cidr);
    // ghcr.io's GitHub "packages" ranges and its blob host's content ranges.
    for (const cidr of [
      "140.82.112.33/32",
      "20.250.119.73/32",
      "185.199.108.0/22",
      "2606:50c0::/32",
    ]) {
      expect(cidrs).toContain(cidr);
    }
    // The general worker policy still applies to both roles.
    expect(
      manifests.some(
        (manifest) =>
          manifest.kind === "NetworkPolicy" && manifest.metadata.name === "fixture-opengeni-worker",
      ),
    ).toBe(true);
  });

  test("adds nothing when egress is open, fetching is off, or the operator turns it off", async () => {
    for (const args of [
      [],
      ["--set", "networkPolicy.enabled=true"],
      [...egressOn, "--set-string", "config.OPENGENI_RECORDING_SPEAKER_MODELS_ARTIFACT=none"],
      [...egressOn, "--set", "worker.control.speakerModelsEgress.enabled=false"],
    ]) {
      const manifests = await render(args);
      expect(
        manifests.some((manifest) => manifest.metadata.name === policyName),
        args.join(" "),
      ).toBe(false);
    }
  });
});

describe("the speaker models alert", () => {
  const alertArgs = [
    "--api-versions",
    "monitoring.coreos.com/v1",
    "--set",
    "observability.prometheusRule.enabled=true",
    "--show-only",
    "templates/prometheusrule.yaml",
  ];
  const alertRule = (manifests: Manifest[]) =>
    manifests
      .flatMap((manifest) => manifest.spec.groups)
      .flatMap((group: any) => group.rules)
      .find((rule: any) => rule.alert === "OpenGeniRecordingSpeakerModelsUnavailable");

  test("fires for a control pod that has had no models for half an hour", async () => {
    const rule = alertRule(await render(alertArgs));
    expect(rule).toBeDefined();
    const promtool = await testTool("promtool");
    const scope = { namespace: "fixture", release: "fixture", environment: "production" };
    const series = (pod: string, source: string, environment = "production") =>
      `opengeni_recording_speaker_models_available{namespace="fixture",release="fixture",environment="${environment}",component="worker-control",pod="${pod}",source="${source}"}`;
    const tests = [
      {
        name: "a pod still without models after 30 minutes fires; one that fetched does not",
        input: [
          { series: series("control-a", "none"), values: "1x40" },
          { series: series("control-a", "fetched"), values: "0x40" },
          { series: series("control-b", "none"), values: "1x2 0x38" },
          { series: series("control-b", "fetched"), values: "0x2 1x38" },
          { series: series("control-c", "baked"), values: "1x40" },
        ],
        expected: [{ component: "worker-control", pod: "control-a" }],
      },
      {
        name: "a fetch that takes under the grace period does not fire",
        input: [{ series: series("control-a", "none"), values: "1x20 0x20" }],
        expected: [],
      },
      {
        name: "another environment does not fire",
        input: [{ series: series("control-a", "none", "staging"), values: "1x40" }],
        expected: [],
      },
    ].map(({ name, input, expected }) => ({
      name,
      interval: "1m",
      input_series: input,
      alert_rule_test: [
        {
          eval_time: "35m",
          alertname: rule.alert,
          exp_alerts: expected.map((labels) => ({
            exp_labels: { ...scope, ...labels, ...rule.labels },
            exp_annotations: expandAlertAnnotations(rule.annotations, { value: 1, labels }),
          })),
        },
      ],
    }));
    const directory = mkdtempSync(join(tmpdir(), "speaker-models-alert-"));
    try {
      writeFileSync(
        join(directory, "rules.yaml"),
        Bun.YAML.stringify({ groups: [{ name: "fixture", labels: scope, rules: [rule] }] }),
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

  test("is left out where speaker models are turned off", async () => {
    const rule = alertRule(
      await render([
        ...alertArgs,
        "--set-string",
        "config.OPENGENI_RECORDING_SPEAKER_MODELS_ARTIFACT=none",
      ]),
    );
    expect(rule).toBeUndefined();
  });
});
