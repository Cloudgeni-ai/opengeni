import { spawn, type ChildProcess } from "node:child_process";
import { chown, chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  POOLER_CONFIG_FILE,
  poolerConsole,
  poolerSettingsFromEnvironment,
} from "../src/pooler-agent";

/** The image the chart runs (deploy/helm/opengeni/values.yaml, pgbouncer.image). */
export const POOLER_TEST_IMAGE = "ghcr.io/cloudnative-pg/pgbouncer:1.26.2-trixie";

/**
 * The pooler pod as two local processes: a real PgBouncer (from PATH, else the
 * chart's image in Docker) and the real agent beside it.
 */
export type TestPooler = {
  port: number;
  directory: string;
  show(command: string): Promise<Record<string, string | null>[]>;
  metrics(): Promise<string>;
  agentLog(): string;
  /** What a stopping pod does: the agent gets SIGTERM and stops the pooler. */
  drain(): Promise<void>;
  /** What losing the node does. */
  kill(): Promise<void>;
  close(): Promise<void>;
};

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function until(what: string, ready: () => Promise<boolean>, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await ready().catch(() => false))) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await Bun.sleep(50);
  }
}

export async function startTestPooler(
  databaseUrl: string,
  environment: Record<string, string> = {},
): Promise<TestPooler> {
  const directory = await mkdtemp(join(tmpdir(), "og-pooler-"));
  const [port, metricsPort] = [await freePort(), await freePort()];
  // PgBouncer refuses to run as root, and its console admits only its own user
  // id, so under root both processes run as nobody.
  const root = process.getuid!() === 0;
  const identity = root ? { uid: 65534, gid: 65534 } : {};
  await chmod(directory, 0o700);
  if (root) await chown(directory, 65534, 65534);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: directory,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    OPENGENI_DATABASE_URL: databaseUrl,
    OPENGENI_POOLER_DIRECTORY: directory,
    OPENGENI_POOLER_PORT: String(port),
    OPENGENI_POOLER_METRICS_PORT: String(metricsPort),
    OPENGENI_POOLER_DRAIN_DELAY_MS: "200",
    OPENGENI_POOLER_PASSWORD_CHECK_MS: "200",
    ...environment,
  };
  let log = "";
  const keep = (child: ChildProcess) => {
    child.stdout?.on("data", (chunk) => (log += String(chunk)));
    child.stderr?.on("data", (chunk) => (log += String(chunk)));
    return child;
  };
  const agent = keep(
    spawn(process.execPath, [join(import.meta.dir, "../src/pooler-agent.ts")], {
      env,
      ...identity,
    }),
  );
  const exists = (name: string) => stat(join(directory, name)).then(() => true);
  await until("the agent has written the configuration", () => exists(POOLER_CONFIG_FILE)).catch(
    (error) => {
      throw new Error(`${String(error)}\n${log}`);
    },
  );
  const config = join(directory, POOLER_CONFIG_FILE);
  const container = `og-pooler-${port}`;
  const binary = Bun.which("pgbouncer");
  const bouncer = keep(
    binary
      ? spawn(binary, [config], { env: { PATH: env.PATH! }, ...identity })
      : spawn("docker", [
          "run",
          "--rm",
          `--name=${container}`,
          "--network=host",
          `--user=${identity.uid ?? process.getuid!()}:${identity.gid ?? process.getgid!()}`,
          `--volume=${directory}:${directory}`,
          "--entrypoint=pgbouncer",
          POOLER_TEST_IMAGE,
          config,
        ]),
  );
  // The test's own console has another user id under root, so it reads the
  // pooler through a helper that has the right one.
  const settings = poolerSettingsFromEnvironment(env);
  const show = async (command: string) => {
    if (!root) {
      const admin = poolerConsole(settings);
      try {
        return await admin.run(command);
      } finally {
        await admin.close();
      }
    }
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const p = await import(${JSON.stringify(join(import.meta.dir, "../src/pooler-agent.ts"))});
         const admin = p.poolerConsole(p.poolerSettingsFromEnvironment());
         process.stdout.write(JSON.stringify(await admin.run(${JSON.stringify(command)})));
         await admin.close();`,
      ],
      { env, ...identity },
    );
    let output = "";
    let errors = "";
    child.stdout.on("data", (chunk) => (output += String(chunk)));
    child.stderr.on("data", (chunk) => (errors += String(chunk)));
    await new Promise((resolve) => child.once("close", resolve));
    if (!output) throw new Error(errors);
    return JSON.parse(output) as Record<string, string | null>[];
  };
  const metrics = async () => {
    const response = await fetch(`http://127.0.0.1:${metricsPort}/metrics`);
    if (!response.ok) throw new Error(`metrics answered ${response.status}`);
    return response.text();
  };
  const exited = (child: ChildProcess) =>
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const signalBouncer = async (signal: "TERM" | "KILL") => {
    if (binary) bouncer.kill(`SIG${signal}`);
    else await exited(spawn("docker", ["kill", `--signal=${signal}`, container]));
  };
  const kill = async () => {
    agent.kill("SIGKILL");
    await signalBouncer("KILL");
    await Promise.all([exited(agent), exited(bouncer)]);
  };
  await until("the pooler answers", async () => Boolean(await metrics())).catch(async (error) => {
    await kill();
    throw new Error(`${String(error)}\n${log}`);
  });
  return {
    port,
    directory,
    show,
    metrics,
    agentLog: () => log,
    drain: async () => {
      agent.kill("SIGTERM");
      await Promise.all([exited(agent), exited(bouncer)]);
    },
    kill,
    close: async () => {
      await kill();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

/** Stands in for the Kubernetes Service: new connections go to the current target. */
export async function startTestService(port: number) {
  let target = port;
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const upstream = createConnection({ host: "127.0.0.1", port: target });
    for (const [one, other] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      sockets.add(one);
      one.setNoDelay(true);
      one.on("error", () => other.destroy());
      one.on("close", () => {
        sockets.delete(one);
        other.destroy();
      });
      one.pipe(other);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as { port: number }).port,
    pointTo(next: number) {
      target = next;
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
