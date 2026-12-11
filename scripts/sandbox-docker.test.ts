import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const WRAPPER = resolve(root, "docker/opengeni-docker");
const SH = Bun.which("sh")!;
const BUN = process.execPath;

let dir: string;
let runDir: string;
/** Engines a test started without the wrapper, killed after it. */
let handStarted: Bun.Subprocess[];

/**
 * A stand-in Docker Engine: it records its environment, working directory,
 * open descriptors and how often it started, then listens on the socket it
 * was given, like dockerd, until it is killed. `mode` "crash" exits at once
 * after a log line.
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
      `pwd > ${join(dir, "engine-cwd")}\n` +
      `ls -l /proc/$$/fd > ${join(dir, "engine-fds")}\n` +
      `echo started >> ${join(dir, "engine-starts")}\n` +
      `cp ${join(dir, "firewall")} ${join(dir, "firewall-at-start")} 2>/dev/null\n` +
      (mode === "crash"
        ? `echo "failed to start daemon: no iptables" >&2\nexit 1\n`
        : `sleep 0.3\nexec ${BUN} ${server} "$@"\n`),
  );
  await chmod(path, 0o755);
  return path;
}

/**
 * A stand-in Docker CLI. A command naming another engine (a flag, DOCKER_HOST
 * or DOCKER_CONTEXT) is recorded and succeeds; any other is recorded and,
 * like the real CLI, succeeds only when an engine listens on the local
 * socket.
 */
async function cli(): Promise<string> {
  const program = join(dir, "cli.js");
  await writeFile(
    program,
    `const args = process.argv.slice(2);\n` +
      `const { realpathSync } = require("node:fs");\n` +
      `const { basename, dirname, join } = require("node:path");\n` +
      `const canonical = (host) => {\n` +
      `  if (!host || !host.startsWith("unix://")) return host;\n` +
      `  const path = host.slice("unix://".length);\n` +
      `  try { return "unix://" + join(realpathSync(dirname(path)), basename(path)); } catch { return host; }\n` +
      `};\n` +
      `const local = canonical(${JSON.stringify(`unix://${join(runDir, "docker.sock")}`)});\n` +
      `const isLocal = (target) => target === "default" || canonical(target) === local;\n` +
      `const named = args.flatMap((arg, i) => {\n` +
      `  const match = /^(-H|--host|-c|--context)(=?)(.*)$/.exec(arg);\n` +
      `  return match ? [match[2] || match[3] ? match[3] : args[i + 1]] : [];\n` +
      `});\n` +
      `const remote = named.some((target) => !isLocal(target)) || (process.env.DOCKER_HOST && !isLocal(process.env.DOCKER_HOST)) || process.env.DOCKER_CONTEXT;\n` +
      `if (!args.includes("version")) {\n` +
      `  require("node:fs").appendFileSync(${JSON.stringify(join(dir, "cli-calls"))}, args.join(" ") + "\\n");\n` +
      `}\n` +
      `if (remote) process.exit(0);\n` +
      `try {\n` +
      `  const socket = await Bun.connect({ unix: local.slice("unix://".length), socket: { data() {} } });\n` +
      `  socket.end();\n` +
      `  process.exit(0);\n` +
      `} catch {\n` +
      `  console.error("Cannot connect to the Docker daemon");\n` +
      `  process.exit(1);\n` +
      `}\n`,
  );
  const path = join(dir, "docker-cli");
  await writeFile(path, `#!${SH}\nexec ${BUN} ${program} "$@"\n`);
  await chmod(path, 0o755);
  return path;
}

function environment(dockerd: string, cliPath: string, env: Record<string, string> = {}) {
  return {
    // The stand-in firewall comes first, so a test never changes the real one.
    PATH: `${join(dir, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: dir,
    OPENGENI_DOCKER_CLI: cliPath,
    OPENGENI_DOCKERD: dockerd,
    OPENGENI_DOCKER_RUN_DIR: runDir,
    OPENGENI_DOCKERD_LOG: join(dir, "dockerd.log"),
    OPENGENI_DOCKERD_WAIT_SECONDS: "10",
    ...env,
  };
}

async function docker(
  args: string[],
  dockerd: string,
  env: Record<string, string> = {},
  prefix: string[] = [],
): Promise<{ code: number; stderr: string }> {
  const child = Bun.spawn([...prefix, SH, WRAPPER, ...args], {
    env: environment(dockerd, await cli(), env),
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

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "opengeni-docker-"));
  runDir = join(dir, "run");
  await mkdir(runDir);
  handStarted = [];
  // A stand-in iptables and ip6tables: `-C` finds a rule `-I` recorded; a
  // tool named in FIREWALL_REFUSES fails every `-I`, as compute's ip6tables
  // and gVisor's iptables do; FIREWALL_REFUSES_PORT fails that port's rules.
  await mkdir(join(dir, "bin"));
  for (const tables of ["iptables", "ip6tables"]) {
    const path = join(dir, "bin", tables);
    await writeFile(
      path,
      `#!${SH}\n` +
        `op="$2"; shift 2\n` +
        `rule="${tables} $*"\n` +
        `case "$op" in\n` +
        `  -C) grep -qxF -- "$rule" ${join(dir, "firewall")} 2>/dev/null ;;\n` +
        `  -I) case " \${FIREWALL_REFUSES:-} " in *" ${tables} "*)\n` +
        `        echo "Warning: something first" >&2; echo "${tables}: Operation not supported" >&2; exit 4 ;;\n` +
        `      esac\n` +
        `      case "$* " in *"--dport \${FIREWALL_REFUSES_PORT:-none} "*)\n` +
        `        echo "${tables}: Bad rule" >&2; exit 1 ;;\n` +
        `      esac\n` +
        `      echo "$rule" >> ${join(dir, "firewall")} ;;\n` +
        `esac\n`,
    );
    await chmod(path, 0o755);
  }
});

afterEach(async () => {
  const pid = await enginePid().catch(() => 0);
  // Never the test runner itself, whatever a broken wrapper left behind.
  if (pid > 0 && pid !== process.pid && alive(pid)) process.kill(pid, "SIGKILL");
  for (const child of handStarted) child.kill("SIGKILL");
  await rm(dir, { recursive: true, force: true });
});

describe("docker on the headless sandbox image", () => {
  test("the first command starts the engine apart from its caller, later ones reuse it", async () => {
    const dockerd = await engine();
    // The caller holds an extra descriptor (a pipe its own reader waits on).
    const child = Bun.spawn([SH, "-c", `exec 3>&1; exec ${SH} ${WRAPPER} ps`], {
      cwd: dir,
      env: environment(dockerd, await cli(), {
        OPENGENI_TASK_SECRET: "do-not-leak",
        HTTPS_PROXY: "http://proxy.internal:3128",
      }),
      stdout: "pipe",
      stderr: "pipe",
    });
    // Returns once the command ends: the engine keeps no descriptor of it open.
    const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect({ code, stdout }).toEqual({ code: 0, stdout: "" });
    expect(await docker(["run", "--rm", "postgres"], dockerd)).toEqual({ code: 0, stderr: "" });

    expect(await lines("engine-starts")).toEqual(["started"]);
    expect(await lines("cli-calls")).toEqual(["ps", "run --rm postgres"]);
    // The engine outlives the command that started it.
    expect(alive(await enginePid())).toBe(true);
    const env = await lines("engine-env");
    expect(env).toContain("HTTPS_PROXY=http://proxy.internal:3128");
    expect(env.some((line) => line.includes("do-not-leak"))).toBe(false);
    expect(env.some((line) => line.startsWith("OPENGENI_"))).toBe(false);
    expect(await lines("engine-cwd")).toEqual(["/"]);
    // The caller's pipes stay with the caller.
    expect((await lines("engine-fds")).filter((line) => line.includes("pipe:"))).toEqual([]);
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

  test("a command that comes while the engine starts waits for it", async () => {
    const dockerd = await engine();
    const first = docker(["ps"], dockerd);
    // The engine has recorded its pid but listens only 0.3 s after it starts.
    for (let i = 0; i < 50 && (await enginePid().catch(() => 0)) === 0; i++) await Bun.sleep(10);
    const second = docker(["images"], dockerd);
    expect(await Promise.all([first, second])).toEqual([
      { code: 0, stderr: "" },
      { code: 0, stderr: "" },
    ]);
    expect(await lines("engine-starts")).toEqual(["started"]);
  });

  test("a socket nothing answers on, with no engine recorded, is replaced", async () => {
    const dockerd = await engine();
    // An engine started by hand and killed left its socket behind.
    const byHand = Bun.spawn([dockerd, "--host", `unix://${join(runDir, "docker.sock")}`], {
      stdout: "ignore",
      stderr: "ignore",
    });
    await Bun.sleep(600);
    byHand.kill("SIGKILL");
    await byHand.exited;
    expect((await lstat(join(runDir, "docker.sock"))).isSocket()).toBe(true);

    expect(await docker(["ps"], dockerd)).toEqual({ code: 0, stderr: "" });
    // By hand once, then ours.
    expect(await lines("engine-starts")).toEqual(["started", "started"]);
    expect(alive(await enginePid())).toBe(true);
  });

  test("an engine that stopped is started again", async () => {
    const dockerd = await engine();
    expect((await docker(["ps"], dockerd)).code).toBe(0);
    process.kill(await enginePid(), "SIGKILL");
    await Bun.sleep(100);
    expect((await docker(["ps"], dockerd)).code).toBe(0);
    expect(await lines("engine-starts")).toEqual(["started", "started"]);
  });

  test("a recorded engine whose pid now belongs to another process is started again", async () => {
    const dockerd = await engine();
    const other = Bun.spawn(["sleep", "60"]);
    handStarted.push(other);
    await writeFile(join(runDir, "opengeni-dockerd.pid"), `${other.pid}\n`);
    expect((await docker(["ps"], dockerd)).code).toBe(0);
    expect(await lines("engine-starts")).toEqual(["started"]);
    expect(await enginePid()).not.toBe(other.pid);
    expect(alive(other.pid)).toBe(true);
  });

  test("an engine started by hand after ours stopped keeps its socket", async () => {
    const dockerd = await engine();
    expect((await docker(["ps"], dockerd)).code).toBe(0);
    process.kill(await enginePid(), "SIGKILL");
    await Bun.sleep(100);
    await rm(join(runDir, "docker.sock"), { force: true });
    handStarted.push(
      Bun.spawn([dockerd, "--host", `unix://${join(runDir, "docker.sock")}`], {
        stdout: "ignore",
        stderr: "ignore",
      }),
    );
    await Bun.sleep(600);

    expect(await docker(["ps"], dockerd)).toEqual({ code: 0, stderr: "" });
    // Ours once, by hand once; the command used the hand-started engine.
    expect(await lines("engine-starts")).toEqual(["started", "started"]);
    expect(await lines("cli-calls")).toEqual(["ps", "ps"]);
    expect(alive(handStarted[0]!.pid)).toBe(true);
  });

  test("an engine that cannot start fails the command with its own log", async () => {
    const result = await docker(["run", "postgres"], await engine("crash"));
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("the Docker Engine could not start in this sandbox");
    expect(result.stderr).toContain("failed to start daemon: no iptables");
    expect(await lines("cli-calls")).toEqual([]);
  });

  test("version, help or another engine named any way leave the local engine alone", async () => {
    const dockerd = await engine();
    for (const args of [["--version"], ["-v"], ["--help"], [], ["compose", "version"]]) {
      expect((await docker(args, dockerd)).code, args.join(" ")).not.toBe(127);
    }
    for (const args of [
      ["-H", "tcp://10.0.0.5:2375", "ps"],
      ["--host=ssh://box", "ps"],
      ["--context", "remote", "ps"],
      ["-c", "remote", "ps"],
      ["--log-level", "debug", "--context=remote", "ps"],
    ]) {
      expect((await docker(args, dockerd)).code, args.join(" ")).toBe(0);
    }
    expect((await docker(["ps"], dockerd, { DOCKER_HOST: "tcp://10.0.0.5:2375" })).code).toBe(0);
    expect((await docker(["ps"], dockerd, { DOCKER_CONTEXT: "remote" })).code).toBe(0);
    await mkdir(join(dir, ".docker"));
    await writeFile(join(dir, ".docker", "config.json"), `{"currentContext": "remote"}`);
    await docker(["ps"], dockerd);
    expect(await lines("engine-starts")).toEqual([]);
    // The default context and DOCKER_HOST naming the local socket are the local engine.
    await writeFile(join(dir, ".docker", "config.json"), `{"currentContext": "default"}`);
    const local = { DOCKER_HOST: `unix://${join(runDir, "docker.sock")}` };
    expect(await docker(["ps"], dockerd, local)).toEqual({ code: 0, stderr: "" });
    expect(await lines("engine-starts")).toEqual(["started"]);
    // The same socket through a link to its directory, as /run is /var/run.
    process.kill(await enginePid(), "SIGKILL");
    await Bun.sleep(100);
    await symlink(runDir, join(dir, "run-link"));
    const linked = { DOCKER_HOST: `unix://${join(dir, "run-link", "docker.sock")}` };
    expect(await docker(["ps"], dockerd, linked)).toEqual({ code: 0, stderr: "" });
    expect(await lines("engine-starts")).toEqual(["started", "started"]);
    // Options naming the local engine are the local engine too.
    for (const args of [
      ["--context", "default", "ps"],
      ["-c", "default", "ps"],
      ["--context=default", "ps"],
      ["-H", `unix://${join(runDir, "docker.sock")}`, "ps"],
      [`--host=unix://${join(dir, "run-link", "docker.sock")}`, "ps"],
    ]) {
      process.kill(await enginePid(), "SIGKILL");
      await Bun.sleep(100);
      expect(await docker(args, dockerd), args.join(" ")).toEqual({ code: 0, stderr: "" });
    }
    expect((await lines("engine-starts")).length).toBe(7);
  });

  test("a caller that cannot start the engine runs the CLI as it is", async () => {
    // The CLI's own error, not the wrapper's.
    const dockerd = await engine();
    if (process.getuid?.() === 0) {
      // As an unprivileged user, as compute's agent is not but others are.
      await chmod(dir, 0o755);
      await writeFile(join(dir, "cli-calls"), "");
      await chmod(join(dir, "cli-calls"), 0o666);
      const nobody = ["setpriv", "--reuid=65534", "--regid=65534", "--clear-groups"];
      expect((await docker(["ps"], dockerd, {}, nobody)).stderr).toContain("Cannot connect");
    } else {
      await chmod(runDir, 0o555);
      try {
        expect((await docker(["ps"], dockerd)).stderr).toContain("Cannot connect");
      } finally {
        await chmod(runDir, 0o755);
      }
    }
    expect(await lines("cli-calls")).toEqual(["ps"]);
    expect(await lines("engine-starts")).toEqual([]);
  });
});

describe("containers and the desktop's services", () => {
  const fence = (tools: string[], ports = [5900, 6080, 7681]) =>
    tools.flatMap((tables) =>
      ["docker0", "br-+"].flatMap((bridge) =>
        ports.map(
          (port) =>
            `${tables} INPUT -i ${bridge} -p tcp --dport ${port} -j REJECT --reject-with tcp-reset`,
        ),
      ),
    );
  const rules = fence(["iptables", "ip6tables"]);
  const logLines = async () =>
    (await readFile(join(dir, "dockerd.log"), "utf8")).split("\n").filter(Boolean);

  test("Docker's bridges are refused the desktop's ports before the engine starts, once", async () => {
    const dockerd = await engine();
    expect(await docker(["ps"], dockerd)).toEqual({ code: 0, stderr: "" });
    expect(await lines("firewall-at-start")).toEqual(rules);
    // A restarted engine finds the rules in place and adds none.
    process.kill(await enginePid(), "SIGKILL");
    await Bun.sleep(100);
    expect((await docker(["ps"], dockerd)).code).toBe(0);
    expect(await lines("engine-starts")).toEqual(["started", "started"]);
    expect(await lines("firewall")).toEqual(rules);
  });

  test("a firewall tool that cannot set rules gets one log line, and the engine still starts", async () => {
    // Compute: IPv4 works, ip6tables has no filter table.
    const dockerd = await engine();
    expect(await docker(["ps"], dockerd, { FIREWALL_REFUSES: "ip6tables" })).toEqual({
      code: 0,
      stderr: "",
    });
    expect(await lines("engine-starts")).toEqual(["started"]);
    expect(await lines("firewall")).toEqual(fence(["iptables"]));
    expect(await logLines()).toEqual([
      "opengeni-docker: ip6tables could not fence the desktop's ports: ip6tables: Operation not supported",
    ]);
  });

  test("where neither tool works, the engine's own failure stays in the lines a command shows", async () => {
    // gVisor: no firewall, and no engine either.
    const result = await docker(["ps"], await engine("crash"), {
      FIREWALL_REFUSES: "iptables ip6tables",
    });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("failed to start daemon: no iptables");
    expect((await logLines()).filter((line) => line.startsWith("opengeni-docker:"))).toEqual([
      "opengeni-docker: iptables could not fence the desktop's ports: iptables: Operation not supported",
      "opengeni-docker: ip6tables could not fence the desktop's ports: ip6tables: Operation not supported",
    ]);
  });

  test("the start scripts' own port variables in the shell change nothing", async () => {
    // The runtime sets them only for the start scripts, on 6080 and 7681.
    for (const env of [
      { STREAM_PORT: "8080" },
      { TERMINAL_PORT: "3000" },
      { STREAM_PORT: "abc" },
    ]) {
      const dockerd = await engine();
      expect((await docker(["ps"], dockerd, env)).code, JSON.stringify(env)).toBe(0);
      expect(await lines("firewall"), JSON.stringify(env)).toEqual(rules);
      expect(await logLines(), JSON.stringify(env)).toEqual([]);
      process.kill(await enginePid(), "SIGKILL");
      await rm(join(dir, "firewall"), { force: true });
      await rm(join(dir, "dockerd.log"), { force: true });
    }
  });

  test("the image's port settings add a fenced port, never replace one", async () => {
    const dockerd = await engine();
    const env = { OPENGENI_DESKTOP_STREAM_PORT: "8080", OPENGENI_TERMINAL_STREAM_PORT: "7681" };
    expect((await docker(["ps"], dockerd, env)).code).toBe(0);
    expect(await lines("firewall")).toEqual(
      fence(["iptables", "ip6tables"], [5900, 6080, 7681, 8080]),
    );
    expect(await logLines()).toEqual([]);
  });

  test("an image port setting that is not a port number is ignored, with one log line", async () => {
    const dockerd = await engine();
    const env = { OPENGENI_DESKTOP_STREAM_PORT: "abc", OPENGENI_TERMINAL_STREAM_PORT: "70000" };
    expect((await docker(["ps"], dockerd, env)).code).toBe(0);
    expect(await lines("firewall")).toEqual(rules);
    expect(await logLines()).toEqual([
      'opengeni-docker: ignored the desktop port setting "abc", not a port number',
      'opengeni-docker: ignored the desktop port setting "70000", not a port number',
    ]);
  });

  test("a rule that fails leaves every other rule set, with one log line per tool", async () => {
    const dockerd = await engine();
    expect((await docker(["ps"], dockerd, { FIREWALL_REFUSES_PORT: "5900" })).code).toBe(0);
    expect(await lines("firewall")).toEqual(fence(["iptables", "ip6tables"], [6080, 7681]));
    expect(await logLines()).toEqual([
      "opengeni-docker: iptables could not fence the desktop's ports: iptables: Bad rule",
      "opengeni-docker: ip6tables could not fence the desktop's ports: ip6tables: Bad rule",
    ]);
  });

  test("the desktop's passwordless VNC server listens on loopback only", async () => {
    const up = await readFile(resolve(root, "docker/desktop/opengeni-desktop-up.sh"), "utf8");
    const x11vnc = up.match(/^start x11vnc x11vnc .*-nopw.*$/m)?.[0] ?? "";
    expect(x11vnc.split(/\s+/)).toContain("-localhost");
    // noVNC reaches it through loopback.
    expect(up).toContain("--vnc localhost:5900");
  });

  test("noVNC and ttyd listen on IPv4 only, where the fence applies", async () => {
    // Compute has no IPv6 firewall, so an IPv6 listener would be open to
    // containers on an IPv6 bridge.
    const up = await readFile(resolve(root, "docker/desktop/opengeni-desktop-up.sh"), "utf8");
    const terminal = await readFile(
      resolve(root, "docker/desktop/opengeni-terminal-up.sh"),
      "utf8",
    );
    expect(up).toMatch(/^start novnc \S+novnc_proxy .*--listen "0\.0\.0\.0:\$PORT"/m);
    expect(terminal).toMatch(/^setsid env HOME=\/workspace ttyd .*--interface 0\.0\.0\.0 /m);
  });
});

// Both images ship it: a deployment with the desktop boots the desktop image
// for every compute chat (computeSourceImage), the headless image otherwise.
for (const [image, file, afterToolchain] of [
  ["headless", "docker/sandbox.Dockerfile", "COPY --from=checkov-runtime"],
  ["desktop", "docker/desktop.Dockerfile", "COPY --from=artifact-runtime-builder"],
] as const) {
  test(`the ${image} image installs Docker Engine with this file in front of its CLI`, async () => {
    const dockerfile = await readFile(resolve(root, file), "utf8");
    const copy = /^COPY --chmod=0755 docker\/opengeni-docker +\/usr\/local\/bin\/docker$/m;
    expect(dockerfile).toContain(
      'packages="docker.io docker-cli docker-compose docker-buildx"; \\\n',
    );
    expect(dockerfile).toMatch(copy);
    expect(dockerfile).toContain('test "$(command -v docker)" = /usr/local/bin/docker; \\\n');
    // The source file is copied with the image's other source files, after the
    // toolchain layers, so editing it rebuilds none of them.
    const copyAt = dockerfile.search(copy);
    expect(copyAt).toBeGreaterThan(dockerfile.indexOf("COPY docker/opengeni-git-askpass"));
    expect(copyAt).toBeGreaterThan(dockerfile.indexOf(afterToolchain));
    expect(dockerfile.indexOf(afterToolchain)).toBeGreaterThan(-1);
    expect(dockerfile).toContain(
      `printf '#!/bin/sh\\nexec /usr/local/bin/docker compose "$@"\\n' >/usr/local/bin/docker-compose; \\\n`,
    );
    // Nothing starts the engine at boot: the image's command stays as it was.
    expect(dockerfile).not.toMatch(/^(CMD|ENTRYPOINT)\b.*dockerd/m);
    // The image's last step still proves every default command after Docker's layer.
    expect(dockerfile.lastIndexOf("check-default-commands.sh")).toBeGreaterThan(copyAt);
  });
}
