import { describe, expect, test } from "bun:test";
import { parseAllDocuments } from "yaml";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const chart = resolve(import.meta.dir, "..");
const helm = Bun.which("helm");

type EnvVar = { name: string; value?: string; valueFrom?: unknown };
type Container = {
  name: string;
  image: string;
  command?: string[];
  resources?: { requests?: { cpu?: string } };
  env?: EnvVar[];
  lifecycle?: { preStop?: { exec?: { command: string[] } } };
  volumeMounts?: Array<{ name: string; mountPath: string }>;
};
type Pod = {
  containers: Container[];
  securityContext?: { runAsUser?: number };
  terminationGracePeriodSeconds?: number;
  volumes?: Array<{ name: string; emptyDir?: { medium?: string } }>;
};
type Manifest = {
  kind: string;
  metadata: { name: string; labels?: Record<string, string> };
  spec?: {
    replicas?: number;
    template?: { spec: Pod };
    jobTemplate?: { spec: { template: { spec: Pod } } };
    ingress?: Array<{ from?: unknown[]; ports?: Array<{ port: number }> }>;
  };
};

async function render(values: Record<string, unknown> = {}, from = chart) {
  if (!helm) throw new Error("helm is required for chart render tests");
  const child = Bun.spawn(
    [helm, "template", "pool-test", from, "--api-versions", "monitoring.coreos.com/v1", "-f", "-"],
    { stdin: new Blob([JSON.stringify(values)]), stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

async function manifests(values: Record<string, unknown> = {}): Promise<Manifest[]> {
  const { stdout, stderr, exitCode } = await render(values);
  if (exitCode !== 0) throw new Error(`helm template failed: ${stderr}`);
  return parseAllDocuments(stdout, { version: "1.1" })
    .map((document) => document.toJS() as Manifest | null)
    .filter((manifest): manifest is Manifest => manifest !== null);
}

const podOf = (manifest: Manifest) =>
  manifest.spec?.template?.spec ?? manifest.spec?.jobTemplate?.spec.template.spec;
const component = (manifest: Manifest) =>
  manifest.metadata.labels?.["app.kubernetes.io/component"] ?? manifest.metadata.name;
const pooler = (all: Manifest[]) =>
  podOf(all.find((item) => item.kind === "Deployment" && component(item) === "pgbouncer")!)!;
const environment = (container: Container) =>
  Object.fromEntries((container.env ?? []).map((item) => [item.name, item.value]));

const enabled = { pgbouncer: { enabled: true } };

describe("connection pooler", () => {
  test.skipIf(!helm)("is off by default and leaves no trace", async () => {
    const { stdout, exitCode } = await render();
    expect(exitCode).toBe(0);
    expect(stdout.toLowerCase()).not.toContain("pgbouncer");
    expect(stdout).not.toContain("OPENGENI_DATABASE_POOLER_URL");
  });

  test.skipIf(!helm)("only the api and worker pods connect through it", async () => {
    const all = await manifests(enabled);
    const pooled = all.filter((manifest) =>
      podOf(manifest)?.containers.some((container) =>
        container.env?.some((item) => item.name === "OPENGENI_DATABASE_POOLER_URL"),
      ),
    );
    expect(pooled.map(component).sort()).toEqual(["api", "worker-control", "worker-turns"]);
    for (const manifest of pooled) {
      expect(environment(podOf(manifest)!.containers[0]!).OPENGENI_DATABASE_POOLER_URL).toBe(
        "postgres://pool-test-opengeni-pgbouncer:6432",
      );
    }
  });

  test.skipIf(!helm)("everything but the pooler's address stays as it was", async () => {
    const [before, after] = [await manifests(), await manifests(enabled)];
    const key = (manifest: Manifest) => `${manifest.kind}/${manifest.metadata.name}`;
    const withoutAddress = (manifest: Manifest) =>
      JSON.stringify(manifest, (_name, value) =>
        Array.isArray(value)
          ? value.filter((item) => item?.name !== "OPENGENI_DATABASE_POOLER_URL")
          : value,
      );
    const kept = new Map(after.map((manifest) => [key(manifest), withoutAddress(manifest)]));
    for (const manifest of before) {
      // The embedded database's policy admits the pooler as one more client.
      if (manifest.kind === "NetworkPolicy") continue;
      expect(kept.get(key(manifest))).toBe(withoutAddress(manifest));
    }
  });

  test.skipIf(!helm)("both containers share one user and a directory in memory", async () => {
    const pod = pooler(await manifests(enabled));
    expect(pod.containers.map((container) => container.name)).toEqual(["pgbouncer", "agent"]);
    expect(pod.securityContext?.runAsUser).toBe(1000);
    expect(pod.volumes?.find((volume) => volume.name === "run")?.emptyDir?.medium).toBe("Memory");
    for (const container of pod.containers) {
      expect(container.volumeMounts?.find((mount) => mount.name === "run")?.mountPath).toBe(
        "/run/pgbouncer",
      );
    }
    // Only the agent knows the login; the pooler reads what the agent wrote.
    const [bouncer, agent] = pod.containers;
    expect(bouncer!.env).toBeUndefined();
    expect(agent!.env?.some((item) => item.name === "OPENGENI_DATABASE_URL")).toBe(true);
    expect(agent!.command).toEqual(["bun", "packages/db/src/pooler-agent.ts"]);
    expect(environment(agent!).OPENGENI_POOLER_POOL_SIZE).toBe("96");
    // Every transaction waits for this container on a node without spare CPU.
    expect(bouncer!.resources?.requests?.cpu).toBe("500m");
  });

  test.skipIf(!helm)("holds the pooler's stop back while its clients move", async () => {
    const pod = pooler(
      await manifests({ pgbouncer: { enabled: true, terminationGracePeriodSeconds: 120 } }),
    );
    expect(pod.terminationGracePeriodSeconds).toBe(120);
    expect(pod.containers[0]!.lifecycle?.preStop?.exec?.command).toEqual(["sleep", "110"]);
    // Of the 120 s, 90 are for another pod to answer at the clients' address.
    expect(environment(pod.containers[1]!)).toMatchObject({
      OPENGENI_POOLER_SERVICE_ADDRESS: "pool-test-opengeni-pgbouncer:6432",
      OPENGENI_POOLER_NEXT_POOLER_WAIT_MS: "90000",
    });
    const short = await render({ pgbouncer: { enabled: true, terminationGracePeriodSeconds: 30 } });
    expect(short.exitCode).not.toBe(0);
    expect(short.stderr).toContain("terminationGracePeriodSeconds must be at least 60");
  });

  test.skipIf(!helm)("refuses a bundled database without room for a rollout", async () => {
    const room = (postgres: object, pgbouncer: object = {}) =>
      render({
        postgres: { enabled: true, ...postgres },
        pgbouncer: { enabled: true, ...pgbouncer },
      });
    // PostgreSQL's own default of 100, against twice a pool of 96 and its reserve of 12.
    const refused = await room({});
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain("needs up to 216 PostgreSQL connections");
    for (const [postgres, pgbouncer, exitCode] of [
      [{ parameters: { max_connections: 215 } }, {}, 1],
      [{ parameters: { max_connections: "216" } }, {}, 0],
      [{ args: ["-c", "max_connections=400"] }, {}, 0],
      [{ args: ["-c", "max_connections=200"] }, {}, 1],
      [{}, { poolSize: 40 }, 0],
      // Two pods, and a third during a rollout.
      [{ parameters: { max_connections: 323 } }, { replicas: 2 }, 1],
      [{ parameters: { max_connections: 324 } }, { replicas: 2 }, 0],
      // Another server's limit is not known here.
      [{ enabled: false }, {}, 0],
    ] as const) {
      expect((await room(postgres, pgbouncer)).exitCode).toBe(exitCode);
    }
  });

  test.skipIf(!helm)("one of two pods stays through a node drain", async () => {
    const budgets = (all: Manifest[]) =>
      all.filter((item) => item.kind === "PodDisruptionBudget" && component(item) === "pgbouncer");
    // A budget for a single pod would block the drain instead.
    expect(budgets(await manifests(enabled))).toEqual([]);
    const two = await manifests({ pgbouncer: { enabled: true, replicas: 2 } });
    expect(budgets(two)[0]!.spec).toMatchObject({ maxUnavailable: 1 });
    const deployment = two.find(
      (item) => item.kind === "Deployment" && component(item) === "pgbouncer",
    )!;
    expect(deployment.spec?.replicas).toBe(2);
    expect(JSON.stringify(pooler(two))).toContain('"topologyKey":"kubernetes.io/hostname"');
  });

  test.skipIf(!helm)("gives both containers the certificates they need", async () => {
    const pod = pooler(
      await manifests({
        pgbouncer: { enabled: true, serverCaSecret: "db-ca", clientTlsSecret: "pool-tls" },
      }),
    );
    const [bouncer, agent] = pod.containers;
    const mounts = (container: Container) => container.volumeMounts!.map((mount) => mount.name);
    expect(mounts(bouncer!)).toContain("server-ca");
    expect(mounts(bouncer!)).toContain("client-tls");
    expect(mounts(agent!)).toContain("server-ca");
    expect(environment(agent!)).toMatchObject({
      NODE_EXTRA_CA_CERTS: "/etc/pgbouncer-server-ca/ca.crt",
      OPENGENI_POOLER_SERVER_CA_FILE: "/etc/pgbouncer-server-ca/ca.crt",
      OPENGENI_POOLER_CLIENT_KEY_FILE: "/etc/pgbouncer-client-tls/tls.key",
    });
  });

  test.skipIf(!helm)("follows a rotation through the same password files", async () => {
    const pod = pooler(
      await manifests({ ...enabled, runtimeDatabasePasswordFiles: { enabled: true } }),
    );
    expect(environment(pod.containers[1]!).OPENGENI_DATABASE_PASSWORD_FILE).toBeString();
  });

  test.skipIf(!helm)(
    "admits only the api, the workers, a stopping pooler and monitoring",
    async () => {
      const all = await manifests({ ...enabled, networkPolicy: { enabled: true } });
      const policy = all.find(
        (item) => item.kind === "NetworkPolicy" && component(item) === "pgbouncer",
      )!;
      const clients = policy.spec!.ingress!.find((rule) => rule.ports?.[0]?.port === 6432)!;
      expect(JSON.stringify(clients.from)).toContain('"app.kubernetes.io/component":"api"');
      expect(JSON.stringify(clients.from)).toContain("opengeni.ai/worker-role");
      expect(JSON.stringify(clients.from)).toContain('"app.kubernetes.io/component":"pgbouncer"');
      expect(clients.from).toHaveLength(3);
    },
  );

  test.skipIf(!helm)("keeps serving old pods while new ones connect directly", async () => {
    const all = await manifests({ pgbouncer: { enabled: true, connect: false } });
    expect(pooler(all).containers).toHaveLength(2);
    expect(JSON.stringify(all)).not.toContain("OPENGENI_DATABASE_POOLER_URL");
  });

  test.skipIf(!helm)("is not removed while a pod still connects through it", async () => {
    // `helm template` has no cluster, so a copy of the chart reads the live pods from its values.
    const copy = await mkdtemp(join(tmpdir(), "pooler-chart-"));
    try {
      await cp(chart, copy, { recursive: true });
      const file = join(copy, "templates/_pgbouncer.tpl");
      const substituted = (await readFile(file, "utf8"))
        .replace(/lookup "apps\/v1" "Deployment" .*(?= -}})/, ".Values.testPooler")
        .replace(/\(lookup "v1" "Pod" [^)]*\)\.items/, ".Values.testPods");
      expect(substituted).not.toContain("(lookup");
      await writeFile(file, substituted);
      const pod = (name: string, pooled: boolean, phase = "Running", release = "pool-test") => ({
        metadata: { name, labels: { "app.kubernetes.io/instance": release } },
        spec: {
          containers: [
            {
              env: pooled ? [{ name: "OPENGENI_DATABASE_POOLER_URL", value: "postgres://p" }] : [],
            },
          ],
        },
        status: { phase },
      });
      const remove = (testPods: object[], more: object = {}) =>
        render({ testPooler: true, testPods, ...more }, copy);

      const old = pod("turns-old", true);
      const refused = await remove([pod("api-new", false), old]);
      expect(refused.exitCode).not.toBe(0);
      expect(refused.stderr).toContain("would fail the turns they run: turns-old.");
      const gone = await remove([
        pod("api-new", false),
        pod("turns-old", true, "Succeeded"),
        pod("another-release", true, "Running", "other"),
      ]);
      expect(gone.exitCode).toBe(0);
      const forced = await remove([old], { upgradeGuard: { allowRemoval: ["pgbouncer"] } });
      expect(forced.exitCode).toBe(0);
      const kept = await remove([old], { pgbouncer: { enabled: true, connect: false } });
      expect(kept.exitCode).toBe(0);
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  });
});
