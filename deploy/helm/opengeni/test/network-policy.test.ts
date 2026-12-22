import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type Manifest = {
  kind: string;
  metadata: { name: string; labels?: Record<string, string> };
  spec?: any;
};

async function render(values: Record<string, unknown>): Promise<Manifest[]> {
  const helm = Bun.which("helm");
  if (!helm) throw new Error("helm is required for chart render tests");
  const root = await mkdtemp(join(tmpdir(), "opengeni-network-policy-"));
  const valuesPath = join(root, "values.json");
  await Bun.write(valuesPath, JSON.stringify(values));
  try {
    const process = Bun.spawn(
      [helm, "template", "np-test", resolve(import.meta.dir, ".."), "-f", valuesPath],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    if (exitCode !== 0) throw new Error(`helm template failed: ${stderr}`);
    return parseDocuments(stdout);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function parseDocuments(text: string): Manifest[] {
  return text
    .split(/^---\s*$/mu)
    .map((document) => document.trim())
    .filter(Boolean)
    .map((document) => Bun.YAML.parse(document) as Manifest)
    .filter((manifest) => manifest && typeof manifest.kind === "string");
}

/** Whether a pod with these labels (in the policy's namespace) matches a selector. */
function selects(selector: any, labels: Record<string, string>): boolean {
  for (const [key, value] of Object.entries(selector?.matchLabels ?? {}))
    if (labels[key] !== value) return false;
  for (const expression of selector?.matchExpressions ?? []) {
    const value = labels[expression.key];
    if (expression.operator === "Exists" && value === undefined) return false;
    if (expression.operator === "In" && !expression.values.includes(value)) return false;
  }
  return true;
}

/** The ports a pod may reach through a policy's ingress rules (`all` without a port list). */
function admittedPorts(
  policy: Manifest,
  pod: { namespace: string; labels: Record<string, string> },
  policyNamespace: string,
): Set<number | "all"> {
  const ports = new Set<number | "all">();
  for (const rule of policy.spec.ingress ?? []) {
    const admitted = (rule.from ?? []).some((peer: any) => {
      const namespaceMatches = peer.namespaceSelector
        ? selects(peer.namespaceSelector, { "kubernetes.io/metadata.name": pod.namespace })
        : pod.namespace === policyNamespace;
      return namespaceMatches && (!peer.podSelector || selects(peer.podSelector, pod.labels));
    });
    if (!admitted) continue;
    if (!rule.ports) ports.add("all");
    for (const port of rule.ports ?? []) ports.add(port.port);
  }
  return ports;
}

async function chartPodLabels(manifests: Manifest[]) {
  const pods = new Map<string, Record<string, string>>();
  for (const manifest of manifests)
    if (manifest.kind === "Deployment")
      pods.set(manifest.metadata.name, manifest.spec.template.metadata.labels);
  return pods;
}

describe("chart NetworkPolicy", () => {
  test("every worker role reaches the API's tool server; other pods do not", async () => {
    const manifests = await render({
      networkPolicy: {
        enabled: true,
        ingressController: {
          namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "ingress-nginx" } },
          podSelector: { matchLabels: { "app.kubernetes.io/name": "ingress-nginx" } },
        },
      },
      artifactMaterializer: { enabled: true },
    });
    const policy = manifests.find(
      (manifest) =>
        manifest.kind === "NetworkPolicy" && manifest.metadata.name === "np-test-opengeni-api",
    )!;
    expect(policy).toBeDefined();
    const pods = await chartPodLabels(manifests);
    const workers = [...pods.entries()].filter(([, labels]) => labels["opengeni.ai/worker-role"]);
    expect(workers.map(([, labels]) => labels["opengeni.ai/worker-role"])).toEqual(
      expect.arrayContaining(["control", "turns"]),
    );
    const apiPort = manifests
      .find(
        (manifest) =>
          manifest.kind === "Deployment" && manifest.metadata.name === "np-test-opengeni-api",
      )!
      .spec.template.spec.containers[0].ports.find(
        (port: any) => port.name === "http",
      ).containerPort;
    for (const [, labels] of workers)
      expect(admittedPorts(policy, { namespace: "default", labels }, "default").has(apiPort)).toBe(
        true,
      );
    // Another release's worker in the namespace is not admitted.
    const [, worker] = workers[0]!;
    expect(
      admittedPorts(
        policy,
        { namespace: "default", labels: { ...worker, "app.kubernetes.io/instance": "other" } },
        "default",
      ).size,
    ).toBe(0);
  });
});

describe("platform stack NetworkPolicies", () => {
  const file = resolve(import.meta.dir, "../../../stacks/opengeni-platform-networkpolicies.yaml");

  test("admit the chart's API and every worker role to NATS and Temporal", async () => {
    const policies = parseDocuments(await readFile(file, "utf8"));
    const manifests = await render({});
    const pods = await chartPodLabels(manifests);
    const clients = [...pods.values()].filter(
      (labels) =>
        labels["app.kubernetes.io/component"] === "api" || labels["opengeni.ai/worker-role"],
    );
    expect(clients.length).toBeGreaterThanOrEqual(3);
    const nats = policies.find((policy) => policy.metadata.name === "opengeni-nats-ingress")!;
    const temporal = policies.find(
      (policy) => policy.metadata.name === "opengeni-temporal-frontend-ingress",
    )!;
    for (const labels of clients) {
      const pod = { namespace: "opengeni", labels };
      expect([...admittedPorts(nats, pod, "opengeni-platform")].sort()).toEqual([4222, 8222]);
      expect([...admittedPorts(temporal, pod, "opengeni-platform")]).toEqual([7233]);
    }
    const web = [...pods.values()].find(
      (labels) => labels["app.kubernetes.io/component"] === "web",
    )!;
    expect(
      admittedPorts(nats, { namespace: "opengeni", labels: web }, "opengeni-platform").size,
    ).toBe(0);
  });

  test("Temporal's own services reach its frontend", async () => {
    const temporal = parseDocuments(await readFile(file, "utf8")).find(
      (policy) => policy.metadata.name === "opengeni-temporal-frontend-ingress",
    )!;
    for (const component of ["history", "matching", "worker", "admintools"]) {
      const labels = {
        "app.kubernetes.io/name": "temporal",
        "app.kubernetes.io/instance": "opengeni-temporal",
        "app.kubernetes.io/component": component,
      };
      expect(
        admittedPorts(temporal, { namespace: "opengeni-platform", labels }, "opengeni-platform"),
      ).toEqual(new Set(["all"]));
    }
  });

  test("the clustered NATS servers reach each other's routes, and only they do", async () => {
    const nats = parseDocuments(await readFile(file, "utf8")).find(
      (policy) => policy.metadata.name === "opengeni-nats-ingress",
    )!;
    // Labels of the upstream chart's StatefulSet pods for release opengeni-nats.
    const server = {
      "app.kubernetes.io/name": "nats",
      "app.kubernetes.io/instance": "opengeni-nats",
      "app.kubernetes.io/component": "nats",
    };
    expect(
      admittedPorts(nats, { namespace: "opengeni-platform", labels: server }, "opengeni-platform"),
    ).toEqual(new Set([6222]));
    // The same labels in another namespace are not the cluster's servers.
    expect(
      admittedPorts(nats, { namespace: "opengeni", labels: server }, "opengeni-platform").size,
    ).toBe(0);
    // The chart's optional nats-box shares the name and instance labels.
    const natsBox = { ...server, "app.kubernetes.io/component": "nats-box" };
    expect(
      admittedPorts(nats, { namespace: "opengeni-platform", labels: natsBox }, "opengeni-platform")
        .size,
    ).toBe(0);
  });

  test("the optional NATS HA overlay clusters three servers that clients can watch", async () => {
    const overlay = Bun.YAML.parse(
      await readFile(
        resolve(import.meta.dir, "../../../stacks/official-nats.ha.values.yaml"),
        "utf8",
      ),
    ) as any;
    const cluster = overlay.config.cluster;
    expect(cluster).toMatchObject({ enabled: true, replicas: 3, noAdvertise: false });
    // One route per peer, so any lost route is announced to clients.
    expect(cluster.merge.pool_size).toBe(-1);
    // Routes require mutual TLS, so reaching port 6222 is not enough to join.
    expect(cluster.tls).toMatchObject({ enabled: true, secretName: "opengeni-nats-route-tls" });
    expect(cluster.tls.merge).toMatchObject({
      verify: true,
      ca_file: "/etc/nats-certs/cluster/ca.crt",
    });
    // nats-server rejects unknown websocket keys, so the overlay sets none.
    expect(overlay.config.websocket).toBeUndefined();
    // One advertised client address per server (the pod IP, bracketed so
    // IPv6 parses too), so clients count servers, not addresses.
    expect(overlay.config.merge.client_advertise).toBe("<< $NATS_CLIENT_ADVERTISE >>");
    const env = Object.keys(overlay.container.env);
    expect(env).toEqual([...env].sort());
    expect(overlay.container.env.NATS_ADVERTISE_IP.valueFrom.fieldRef.fieldPath).toBe(
      "status.podIP",
    );
    expect(overlay.container.env.NATS_CLIENT_ADVERTISE).toBe('"[$(NATS_ADVERTISE_IP)]:4222"');
    expect(overlay.podDisruptionBudget.enabled).toBe(true);
    const [antiAffinity, ...rest] =
      overlay.podTemplate.merge.spec.affinity.podAntiAffinity
        .requiredDuringSchedulingIgnoredDuringExecution;
    expect(rest).toEqual([]);
    expect(antiAffinity.topologyKey).toBe("kubernetes.io/hostname");
    expect(antiAffinity.labelSelector.matchLabels.$tplYaml).toContain("nats.selectorLabels");
    // The single-server default stays unclustered.
    const base = Bun.YAML.parse(
      await readFile(resolve(import.meta.dir, "../../../stacks/official-nats.values.yaml"), "utf8"),
    ) as any;
    expect(base.config.cluster.enabled).toBe(false);
  });

  test("the route certificate covers every route host the chart dials", async () => {
    const documents = parseDocuments(
      await readFile(
        resolve(import.meta.dir, "../../../stacks/official-nats.ha.route-tls.yaml"),
        "utf8",
      ),
    ) as any[];
    const route = documents.find(
      (doc) => doc.kind === "Certificate" && doc.spec.secretName === "opengeni-nats-route-tls",
    );
    expect(route.spec.usages).toEqual(expect.arrayContaining(["server auth", "client auth"]));
    const caIssuer = documents.find(
      (doc) => doc.kind === "Issuer" && doc.metadata.name === route.spec.issuerRef.name,
    );
    const ca = documents.find(
      (doc) => doc.kind === "Certificate" && doc.spec.secretName === caIssuer.spec.ca.secretName,
    );
    expect(ca.spec.isCA).toBe(true);
    // Route URLs are <statefulset>-<n>.<headless service>:6222 (chart 2.14.4).
    const matches = (host: string) =>
      route.spec.dnsNames.some((name: string) =>
        name.startsWith("*.") ? host.slice(host.indexOf(".")) === name.slice(1) : host === name,
      );
    for (const index of [0, 1, 2]) {
      expect(matches(`opengeni-nats-${index}.opengeni-nats-headless`)).toBe(true);
      expect(
        matches(
          `opengeni-nats-${index}.opengeni-nats-headless.opengeni-platform.svc.cluster.local`,
        ),
      ).toBe(true);
    }
    for (const doc of documents) {
      expect(doc.metadata.namespace).toBe("opengeni-platform");
    }
  });
});
