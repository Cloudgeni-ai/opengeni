import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const WRAPPER = resolve(root, "docker/opengeni-docker");
const SH = Bun.which("sh")!;

let dir: string;
let runDir: string;

/**
 * A stand-in Docker Engine: it records its environment and how often it
 * started, then listens on the socket it was given, like dockerd, until it is
 * killed. `mode` "crash" exits at once after a log line.
 */
async function engine(mode: "serve" | "crash" = "serve"): Promise<string> {
  const server = join(dir, "engine.js");
  await writeFile(
    server,
    `const host = process.argv.find((arg) => arg.startsWith("unix://"));\n` +
      `Bun.listen({ unix: host.slice("unix://".length), socket: { data() {} } });\n` +
      `setInterval(() => {}, 1 << 30);\n`,
  );
  const path = join(dir, "dockerd");
  await writeFile(
    path,
    `#!${SH}\n` +
      `env > ${join(dir, "engine-env")}\n` +
      `echo started >> ${join(dir, "engine-starts")}\n` +
      (mode === "crash"
        ? `echo "failed to start daemon: no iptables" >&2\nexit 1\n`
        : `sleep 0.3\nexec ${process.execPath} ${server} "$@"\n`),
  );
  await chmod(path, 0o755);
  return path;
}

/** A stand-in Docker CLI: `version` answers once the socket exists; everything else is recorded. */
async function cli(): Promise<string> {
  const path = join(dir, "docker-cli");
  await writeFile(
    path,
    `#!${SH}\n` +
      `if [ "$1" = version ]; then [ -S ${join(runDir, "docker.sock")} ]; exit $?; fi\n` +
      `echo "$*" >> ${join(dir, "cli-calls")}\n`,
  );
  await chmod(path, 0o755);
  return path;
}

async function docker(
  args: string[],
  dockerd: string,
  env: Record<string, string> = {},
): Promise<{ code: number; stderr: string }> {
  const child = Bun.spawn([SH, WRAPPER, ...args], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      OPENGENI_DOCKER_CLI: await cli(),
      OPENGENI_DOCKERD: dockerd,
      OPENGENI_DOCKER_RUN_DIR: runDir,
      OPENGENI_DOCKERD_LOG: join(dir, "dockerd.log"),
      OPENGENI_DOCKERD_WAIT_SECONDS: "10",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  return { code, stderr };
}

async function lines(name: string): Promise<string[]> {
  const text = await readFile(join(dir, name), "utf8").catch(() => "");
  return text.split("\n").filter(Boolean);
}

async function enginePid(): Promise<number> {
  return Number((await readFile(join(runDir, "opengeni-dockerd.pid"), "utf8")).trim());
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "opengeni-docker-"));
  runDir = join(dir, "run");
  await Bun.$`mkdir -p ${runDir}`;
});

afterEach(async () => {
  const pid = await enginePid().catch(() => 0);
  if (pid > 0) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  await rm(dir, { recursive: true, force: true });
});

describe("docker on the headless sandbox image", () => {
  test("the first command starts the engine with a clean environment, later ones reuse it", async () => {
    const dockerd = await engine();
    const first = await docker(["ps"], dockerd, {
      OPENGENI_TASK_SECRET: "do-not-leak",
      HTTPS_PROXY: "http://proxy.internal:3128",
    });
    expect(first).toEqual({ code: 0, stderr: "" });
    expect(await docker(["run", "--rm", "postgres"], dockerd)).toEqual({ code: 0, stderr: "" });

    expect(await lines("engine-starts")).toEqual(["started"]);
    expect(await lines("cli-calls")).toEqual(["ps", "run --rm postgres"]);
    // The engine outlives the command that started it.
    const pid = await enginePid();
    expect(() => process.kill(pid, 0)).not.toThrow();
    const environment = await lines("engine-env");
    expect(environment).toContain("HTTPS_PROXY=http://proxy.internal:3128");
    expect(environment.some((line) => line.includes("do-not-leak"))).toBe(false);
    expect(environment.some((line) => line.startsWith("OPENGENI_"))).toBe(false);
  });

  test("commands at the same time start one engine", async () => {
    const dockerd = await engine();
    const results = await Promise.all(
      [1, 2, 3, 4].map((n) => docker(["ps", `--filter=name=${n}`], dockerd)),
    );
    expect(results.map((result) => result.code)).toEqual([0, 0, 0, 0]);
    expect(await lines("engine-starts")).toEqual(["started"]);
    expect((await lines("cli-calls")).sort()).toEqual(
      [1, 2, 3, 4].map((n) => `ps --filter=name=${n}`),
    );
  });

  test("an engine that stopped is started again", async () => {
    const dockerd = await engine();
    expect((await docker(["ps"], dockerd)).code).toBe(0);
    process.kill(await enginePid(), "SIGKILL");
    await Bun.sleep(100);
    expect((await docker(["ps"], dockerd)).code).toBe(0);
    expect(await lines("engine-starts")).toEqual(["started", "started"]);
  });

  test("an engine that cannot start fails the command with its own log", async () => {
    const result = await docker(["run", "postgres"], await engine("crash"));
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("the Docker Engine could not start in this sandbox");
    expect(result.stderr).toContain("failed to start daemon: no iptables");
    expect(await lines("cli-calls")).toEqual([]);
  });

  test("version, help, another engine or no rights to start one leave the engine alone", async () => {
    const dockerd = await engine();
    for (const args of [["--version"], ["-v"], ["--help"], []]) {
      expect((await docker(args, dockerd)).code).toBe(0);
    }
    expect((await docker(["ps"], dockerd, { DOCKER_HOST: "tcp://10.0.0.5:2375" })).code).toBe(0);
    expect((await docker(["ps"], dockerd, { DOCKER_CONTEXT: "remote" })).code).toBe(0);
    await chmod(runDir, 0o555);
    try {
      if (process.getuid?.() !== 0) expect((await docker(["ps"], dockerd)).code).toBe(0);
    } finally {
      await chmod(runDir, 0o755);
    }
    expect(await lines("engine-starts")).toEqual([]);
  });
});

test("the headless image installs Docker Engine with this file in front of its CLI", async () => {
  const dockerfile = await readFile(resolve(root, "docker/sandbox.Dockerfile"), "utf8");
  expect(dockerfile).toContain(
    'packages="docker.io docker-cli docker-compose docker-buildx"; \\\n',
  );
  expect(dockerfile).toContain("COPY --chmod=0755 docker/opengeni-docker /usr/local/bin/docker\n");
  expect(dockerfile).toContain('test "$(command -v docker)" = /usr/local/bin/docker; \\\n');
  // The image's last step still proves every default command after Docker's layer.
  expect(dockerfile.lastIndexOf("check-default-commands.sh")).toBeGreaterThan(
    dockerfile.indexOf("docker/opengeni-docker"),
  );
});
