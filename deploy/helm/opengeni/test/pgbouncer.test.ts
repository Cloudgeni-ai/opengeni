import { describe, expect, test } from "bun:test";
import { parseAllDocuments } from "yaml";
import { resolve } from "node:path";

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

async function render(values: Record<string, unknown> = {}) {
  if (!helm) throw new Error("helm is required for chart render tests");
  const child = Bun.spawn(
    [helm, "template", "pool-test", chart, "--api-versions", "monitoring.coreos.com/v1", "-f", "-"],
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
    const short = await render({ pgbouncer: { enabled: true, terminationGracePeriodSeconds: 30 } });
    expect(short.exitCode).not.toBe(0);
    expect(short.stderr).toContain("terminationGracePeriodSeconds must be at least 60");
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

  test.skipIf(!helm)("admits only the api, the workers and monitoring", async () => {
    const all = await manifests({ ...enabled, networkPolicy: { enabled: true } });
    const policy = all.find(
      (item) => item.kind === "NetworkPolicy" && component(item) === "pgbouncer",
    )!;
    const clients = policy.spec!.ingress!.find((rule) => rule.ports?.[0]?.port === 6432)!;
    expect(JSON.stringify(clients.from)).toContain('"app.kubernetes.io/component":"api"');
    expect(JSON.stringify(clients.from)).toContain("opengeni.ai/worker-role");
    expect(clients.from).toHaveLength(2);
  });
});
