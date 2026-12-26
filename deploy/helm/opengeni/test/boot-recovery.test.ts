/**
 * After a single-node machine reboots, every pod starts at once. Measured on
 * k3s, the core services took about 4 minutes: Temporal's Postgres wait hung
 * on one connect for the kernel's whole SYN timeout (kube-proxy had not yet
 * programmed the Service), liveness then killed Temporal, and the API and
 * workers, which listen only once Temporal answers, were killed by liveness
 * too and restarted with growing back-off.
 */
import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

type Probe = {
  httpGet?: { path: string };
  tcpSocket?: { port: string };
  initialDelaySeconds?: number;
  periodSeconds?: number;
  failureThreshold?: number;
  timeoutSeconds?: number;
};
type Container = {
  name: string;
  command?: string[];
  args?: string[];
  startupProbe?: Probe;
  readinessProbe?: Probe;
  livenessProbe?: Probe;
};
type Manifest = {
  kind: string;
  metadata: { name: string };
  spec?: { template?: { spec?: { containers?: Container[] } } };
};

const chart = resolve(import.meta.dir, "..");
const singleNode = resolve(chart, "values.single-node.example.yaml");

async function render(args: string[]): Promise<Manifest[]> {
  const helm = Bun.which("helm");
  if (!helm) throw new Error("helm is required for chart render tests");
  const child = Bun.spawn([helm, "template", "boot", chart, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`helm template failed: ${stderr}`);
  return stdout
    .split(/^---\s*$/mu)
    .map((document) => document.trim())
    .filter(Boolean)
    .map((document) => Bun.YAML.parse(document) as Manifest)
    .filter((manifest) => manifest && typeof manifest.kind === "string");
}

function container(manifests: Manifest[], name: string, kind = "Deployment"): Container {
  const found = manifests.find(
    (manifest) => manifest.kind === kind && manifest.metadata.name === name,
  );
  expect(found).toBeDefined();
  return found!.spec!.template!.spec!.containers![0]!;
}

/** How long a startup probe lets a container take before liveness may restart it. */
const startupWindowSeconds = (probe: Probe | undefined) =>
  (probe?.periodSeconds ?? 10) * (probe?.failureThreshold ?? 3);

describe("recovery after a machine boots", () => {
  test("Postgres isn't restarted while it recovers from a crash or answers slowly", async () => {
    const postgres = container(
      await render(["-f", singleNode]),
      "boot-opengeni-postgres",
      "StatefulSet",
    );
    // pg_isready fails for the whole of crash recovery.
    expect(startupWindowSeconds(postgres.startupProbe)).toBeGreaterThanOrEqual(1_800);
    // The Kubernetes default of 1 s fails on a busy machine.
    expect(postgres.readinessProbe?.timeoutSeconds).toBeGreaterThanOrEqual(5);
    expect(postgres.livenessProbe?.timeoutSeconds).toBeGreaterThanOrEqual(5);
    expect(startupWindowSeconds(postgres.livenessProbe)).toBeGreaterThanOrEqual(120);
  });

  test("Temporal waits for Postgres with a connect timeout, and liveness waits for it to start", async () => {
    const temporal = container(await render(["-f", singleNode]), "boot-opengeni-temporal");
    expect(temporal.command).toEqual(["/bin/sh", "-c"]);
    const script = temporal.args!.join("\n");
    // Each try gives up after 2 s instead of hanging for the SYN timeout.
    expect(script).toContain('until nc -z -w 2 "$host" "$DB_PORT"; do');
    // Then the image's own entrypoint, as before.
    expect(script).toContain("exec /etc/temporal/entrypoint.sh autosetup");
    expect(temporal.startupProbe?.tcpSocket?.port).toBe("grpc");
    expect(startupWindowSeconds(temporal.startupProbe)).toBeGreaterThanOrEqual(600);
    expect(temporal.livenessProbe?.initialDelaySeconds).toBeUndefined();
    expect(temporal.readinessProbe?.periodSeconds).toBeLessThanOrEqual(5);
  });

  test("the single-node API and workers aren't restarted while they wait for their dependencies", async () => {
    const manifests = await render(["-f", singleNode]);
    for (const name of [
      "boot-opengeni-api",
      "boot-opengeni-worker-control",
      "boot-opengeni-worker-turns",
    ]) {
      const probe = container(manifests, name).startupProbe;
      expect(probe?.httpGet?.path).toBe("/healthz");
      // Longer than the startup dependency retries (30 tries, up to 5 s apart).
      expect(startupWindowSeconds(probe)).toBeGreaterThanOrEqual(300);
      expect(probe?.periodSeconds).toBeLessThanOrEqual(2);
    }
  });

  test("by default a replacement API or worker outlasts a NATS restart before liveness applies", async () => {
    // A node drain restarts NATS for about a minute; a replacement pod that
    // starts meanwhile must not be liveness-killed while it waits to connect.
    const manifests = await render([]);
    for (const name of [
      "boot-opengeni-api",
      "boot-opengeni-worker-control",
      "boot-opengeni-worker-turns",
    ]) {
      const probe = container(manifests, name).startupProbe;
      expect(probe?.httpGet?.path).toBe("/healthz");
      expect(startupWindowSeconds(probe)).toBeGreaterThanOrEqual(300);
      expect(probe?.periodSeconds).toBeLessThanOrEqual(2);
    }
    const disabled = await render([
      "--set",
      "worker.probes.startup.enabled=false",
      "--set",
      "api.probes.startup.enabled=false",
    ]);
    for (const name of [
      "boot-opengeni-api",
      "boot-opengeni-worker-control",
      "boot-opengeni-worker-turns",
    ])
      expect(container(disabled, name).startupProbe).toBeUndefined();
  });
});
