/**
 * The workspace transfer job's own shell scripts, run with real bash against
 * real processes. A job is only ever decided gone from proof (`kill -0`
 * failing, or a successful read showing another identity); helpers that fail
 * (a full process table, a busy box, a missing tool) must never make a live
 * job look gone. Each test here makes the helpers fail and checks that
 * nothing live is stopped, removed or reported lost.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROCESS_IDENTITY_FUNCTIONS,
  WORKSPACE_TRANSFER_ROOT,
  parseWorkspaceTransferPoll,
  workspaceTransferDirectory,
  workspaceTransferJobScript,
  workspaceTransferLaunchSteps,
  workspaceTransferPollScript,
  workspaceTransferRemoveScript,
  workspaceTransferSettleScript,
} from "../src/sandbox/workspace-transfer-job";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** This file's own transfer root. The scripts sweep every job under the root
 * they name, so with the box's shared one a test running at the same time could
 * remove these jobs, or have its own removed. */
const transferRoot = mkdtempSync(join(tmpdir(), "opengeni-transfer-root-"));
afterAll(() => rmSync(transferRoot, { recursive: true, force: true }));

/** `text` with the box's transfer root replaced by this file's own. */
function underOwnRoot(text: string): string {
  return text.replaceAll(WORKSPACE_TRANSFER_ROOT, transferRoot);
}

function scratch(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

/** A job directory for a fresh operation, removed after the test. */
function jobDir(kind: "import" | "export" = "import"): { dir: string; operationId: string } {
  const operationId = crypto.randomUUID();
  const dir = underOwnRoot(workspaceTransferDirectory(kind, operationId));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(`${dir}.launching`, { force: true });
  });
  return { dir, operationId };
}

/** A directory of helper commands that always fail, put first on PATH. The
 * job's scripts read process command lines and identities with these
 * (`tr`, `ps`, `sed`, `cut`, `cat`, `awk`, `head`). */
function failingHelpers(): string {
  const dir = scratch("opengeni-failing-helpers-");
  for (const name of ["tr", "ps", "sed", "cut", "cat", "awk", "head"]) {
    writeFileSync(join(dir, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  }
  return dir;
}

function bash(script: string, helpers?: string): { exitCode: number; stdout: string } {
  const result = Bun.spawnSync(["bash", "-c", underOwnRoot(script)], {
    env: { ...process.env, PATH: helpers ? `${helpers}:${process.env.PATH}` : process.env.PATH },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { exitCode: result.exitCode, stdout: result.stdout.toString() };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A long-lived process whose command line names `script` (as a job's shell
 * and transfer do), killed after the test. */
function processNaming(script: string): Bun.Subprocess {
  // The trailing `:` keeps bash from replacing itself with sleep, so the
  // script stays on the process's command line.
  const child = Bun.spawn(["bash", "-c", "sleep 120; :", script], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  cleanups.push(() => child.kill("SIGKILL"));
  return child;
}

function identity(pid: number): string {
  return bash(`${PROCESS_IDENTITY_FUNCTIONS}; opengeni_proc_ident ${pid}`).stdout;
}

/** What a running job leaves in its directory: its shell and transfer
 * processes with their recorded identities, a signed configuration, a
 * partial file, and a heartbeat long stale (so only the processes can tell). */
function runningJob(dir: string, runner: number, job: number, partial: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const old = Math.floor(Date.now() / 1000) - 3600;
  writeFileSync(join(dir, "started"), `${old}\n`);
  writeFileSync(join(dir, "heartbeat"), `${old}\n`);
  writeFileSync(join(dir, "runner"), String(runner));
  writeFileSync(join(dir, "pid"), String(job));
  writeFileSync(join(dir, "ident"), `runner ${identity(runner)}\njob ${identity(job)}\n`);
  writeFileSync(join(dir, "config"), 'url = "https://storage.test/object?signature=secret"\n');
  writeFileSync(join(dir, "temp"), partial);
  writeFileSync(partial, "partial bytes");
}

describe("workspace transfer job scripts", () => {
  test("failing helpers never make a live job gone: settle, poll, remove and a launch's sweep leave it running", async () => {
    const workspace = scratch("opengeni-transfer-workspace-");
    const helpers = failingHelpers();
    const { dir } = jobDir();
    const shell = processNaming(`${dir}/run.sh`);
    const runner = shell.pid;
    const job = processNaming(`${dir}/run.sh`).pid;
    const partial = join(workspace, ".opengeni-download-live.tmp");
    // Another job whose recorded shell id now belongs to an unrelated process.
    const { dir: reused } = jobDir();
    const unrelated = Bun.spawn(["sleep", "120"], { stdio: ["ignore", "ignore", "ignore"] });
    cleanups.push(() => unrelated.kill("SIGKILL"));
    const reusedPartial = join(workspace, ".opengeni-download-reused.tmp");
    runningJob(dir, runner, job, partial);
    runningJob(reused, unrelated.pid, unrelated.pid, reusedPartial);

    const untouched = () => {
      for (const path of [
        dir,
        `${dir}/config`,
        partial,
        reused,
        `${reused}/config`,
        reusedPartial,
      ]) {
        expect(existsSync(path)).toBeTrue();
      }
      for (const pid of [runner, job, unrelated.pid]) expect(alive(pid)).toBeTrue();
    };

    expect(bash(workspaceTransferSettleScript(), helpers).exitCode).toBe(0);
    untouched();

    const poll = bash(
      workspaceTransferPollScript({ dir, frame: "f", waitSeconds: 0, progress: "echo 7" }),
      helpers,
    );
    expect(parseWorkspaceTransferPoll(poll.stdout, "f")).toEqual({
      kind: "running",
      transferredBytes: 7,
    });

    bash(workspaceTransferRemoveScript([dir, reused]), helpers);
    untouched();

    // A launch of another operation sweeps lost jobs before it claims its own.
    const { dir: launched } = jobDir();
    const launch = bash(
      [
        "set +e",
        "staged=",
        `dir='${launched}'`,
        ...workspaceTransferLaunchSteps({
          launchedMarker: "LAUNCHED",
          unavailableMarker: "UNAVAILABLE",
          jobScript: "exit 0",
          withConfig: false,
        }),
      ].join("\n"),
      helpers,
    );
    expect(launch.stdout).toContain("LAUNCHED\tstarted");
    untouched();

    // The same scripts with working helpers: the unrelated process is
    // provably not the job's, so its job is swept without signalling it; the
    // live job stays until its shell is provably gone, and then goes.
    expect(bash(workspaceTransferSettleScript()).exitCode).toBe(0);
    expect(existsSync(reused)).toBeFalse();
    expect(existsSync(reusedPartial)).toBeFalse();
    expect(alive(unrelated.pid)).toBeTrue();
    expect(existsSync(`${dir}/config`)).toBeTrue();
    expect(alive(runner)).toBeTrue();
    // Its parent reaps it (a process that is only a zombie still exists).
    shell.kill("SIGKILL");
    await shell.exited;
    expect(bash(workspaceTransferSettleScript()).exitCode).toBe(0);
    expect(existsSync(dir)).toBeFalse();
    expect(existsSync(partial)).toBeFalse();
  }, 30_000);

  test.skipIf(!existsSync("/proc/self"))(
    "a killed job whose processes nobody reaps is gone: its zombies are not running",
    async () => {
      // A box whose init does not reap orphans keeps a killed job's shell and
      // transfer as zombies. `kill -0` still finds them, but they have
      // ended; the job's directory and signed configuration must go.
      const workspace = scratch("opengeni-transfer-workspace-");
      const pids = join(scratch("opengeni-zombies-"), "pids");
      // The two children end after bash has become `sleep`, which never
      // reaps them (a child that ended before the exec could be reaped by
      // bash itself).
      const parent = Bun.spawn(
        [
          "bash",
          "-c",
          `sleep 0.3 & echo $! >"$1"; sleep 0.3 & echo $! >>"$1"; exec sleep 120`,
          "-",
          pids,
        ],
        { stdio: ["ignore", "ignore", "ignore"] },
      );
      cleanups.push(() => parent.kill("SIGKILL"));
      const state = (pid: number) => {
        try {
          return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)!.charAt(0);
        } catch {
          return "";
        }
      };
      let zombies: number[] = [];
      for (let i = 0; i < 100; i++) {
        zombies = existsSync(pids)
          ? readFileSync(pids, "utf8").trim().split("\n").filter(Boolean).map(Number)
          : [];
        if (zombies.length === 2 && zombies.every((pid) => state(pid) === "Z")) break;
        await Bun.sleep(50);
      }
      expect(zombies.map(state)).toEqual(["Z", "Z"]);
      for (const pid of zombies) expect(alive(pid)).toBeTrue();
      const [runner, job] = zombies as [number, number];
      const { dir } = jobDir();
      const partial = join(workspace, ".opengeni-download-zombie.tmp");
      runningJob(dir, runner, job, partial);

      // The state is read with builtins, so failing helpers do not matter.
      const check = (pid: number) =>
        bash(`${PROCESS_IDENTITY_FUNCTIONS}; opengeni_alive ${pid}`, failingHelpers()).exitCode;
      expect(check(runner)).toBe(1);
      expect(check(job)).toBe(1);
      expect(check(parent.pid)).toBe(0);

      expect(bash(workspaceTransferSettleScript(), failingHelpers()).exitCode).toBe(0);
      expect(existsSync(dir)).toBeFalse();
      expect(existsSync(partial)).toBeFalse();
      expect(alive(parent.pid)).toBeTrue();
    },
    30_000,
  );

  test("a healthy job outlives its watchdog's identity check while helper commands fail", async () => {
    const helpers = failingHelpers();
    const { dir } = jobDir("export");
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, "config"), "signed\n");
    // Longer than the watchdog's identity check (every fifteenth two-second
    // round), which is where a failed read used to count as a gone shell.
    writeFileSync(join(dir, "run.sh"), workspaceTransferJobScript(dir, "sleep 33; printf done"));
    const runner = Bun.spawn(["bash", join(dir, "run.sh")], {
      env: { ...process.env, PATH: `${helpers}:${process.env.PATH}` },
      stdio: ["ignore", "pipe", "ignore"],
    });
    cleanups.push(() => runner.kill("SIGKILL"));
    expect(await runner.exited).toBe(0);
    expect(readFileSync(join(dir, "status"), "utf8")).toBe("0");
    expect(readFileSync(join(dir, "out"), "utf8")).toBe("done");
    expect(existsSync(join(dir, "config"))).toBeFalse();
  }, 60_000);

  test("a job whose transfer is killed exits non-zero, and a failed one leaves no signed file", async () => {
    const { dir } = jobDir("export");
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, "config"), "signed\n");
    writeFileSync(join(dir, "run.sh"), workspaceTransferJobScript(dir, "sleep 30"));
    const killed = Bun.spawn(["bash", join(dir, "run.sh")], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    cleanups.push(() => killed.kill("SIGKILL"));
    for (let i = 0; i < 100 && !existsSync(join(dir, "ident")); i++) await Bun.sleep(20);
    const body = Number(readFileSync(join(dir, "pid"), "utf8"));
    // What a watchdog (or anything else) ending the transfer's group does.
    process.kill(-body, "SIGKILL");
    expect(await killed.exited).toBe(137);
    expect(readFileSync(join(dir, "status"), "utf8")).toBe("137");

    // An export's part loop that fails keeps its current part's signed PUT
    // in part.curl; the job removes it with the configuration.
    const { dir: failed } = jobDir("export");
    mkdirSync(failed, { mode: 0o700 });
    writeFileSync(join(failed, "config"), "signed\n");
    writeFileSync(
      join(failed, "run.sh"),
      workspaceTransferJobScript(failed, `printf 'url = "signed part"' >"$dir/part.curl"; exit 74`),
    );
    const run = Bun.spawn(["bash", join(failed, "run.sh")], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    expect(await run.exited).toBe(0);
    expect(readFileSync(join(failed, "status"), "utf8")).toBe("74");
    expect(existsSync(join(failed, "config"))).toBeFalse();
    expect(existsSync(join(failed, "part.curl"))).toBeFalse();
  }, 30_000);

  test("a finished result another request removes while it is read is absent, never unreadable", async () => {
    const finished = (files: Record<string, string>) => {
      const { dir } = jobDir();
      mkdirSync(dir, { recursive: true });
      for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
      return dir;
    };
    const poll = (dir: string, helpers?: string) => {
      const result = bash(
        workspaceTransferPollScript({ dir, frame: "f", waitSeconds: 0, progress: "echo 0" }),
        helpers,
      );
      return { ...result, state: parseWorkspaceTransferPoll(result.stdout, "f") };
    };

    // Removed after the check found its status, before it read anything.
    const taken = finished({ status: "0", out: "saved\n" });
    const taker = scratch("opengeni-taking-helpers-");
    writeFileSync(join(taker, "cat"), `#!/bin/sh\nrm -rf '${taken}'\nexec /bin/cat "$@"\n`, {
      mode: 0o755,
    });
    expect(poll(taken, taker).state).toEqual({ kind: "absent" });

    // Its output already gone, its status about to go.
    const half = finished({ status: "0" });
    const removal = Bun.spawn(["bash", "-c", 'sleep 0.3; rm -rf -- "$0"', half]);
    expect(poll(half).state).toEqual({ kind: "absent" });
    await removal.exited;

    // Both files there: the result, with its output. No output at all (a full
    // disk) is still a result, and helpers that fail never make it look taken.
    const kept = finished({ status: "0", out: "saved\n" });
    expect(poll(kept).state).toEqual({ kind: "done", exitCode: 0, stdout: "saved\n" });
    expect(poll(finished({ status: "7" })).state).toEqual({
      kind: "done",
      exitCode: 7,
      stdout: "",
    });
    expect(poll(kept, failingHelpers())).toMatchObject({ exitCode: 1, state: null });
  });

  test("finished results nobody reads go after a day, through a launch's sweep and the settle script", () => {
    const finished = (age: number) => {
      const { dir } = jobDir("export");
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(join(dir, "started"), "1\n");
      writeFileSync(join(dir, "out"), "result");
      writeFileSync(join(dir, "status"), "0");
      const when = new Date(Date.now() - age);
      utimesSync(join(dir, "status"), when, when);
      return dir;
    };
    const day = 24 * 60 * 60 * 1000;
    let old = finished(day + 10 * 60 * 1000);
    const fresh = finished(day - 10 * 60 * 1000);
    expect(bash(workspaceTransferSettleScript()).exitCode).toBe(0);
    expect(existsSync(old)).toBeFalse();
    expect(existsSync(fresh)).toBeTrue();

    old = finished(day + 10 * 60 * 1000);
    const { dir: launched } = jobDir();
    const launch = bash(
      [
        "set +e",
        "staged=",
        `dir='${launched}'`,
        ...workspaceTransferLaunchSteps({
          launchedMarker: "LAUNCHED",
          unavailableMarker: "UNAVAILABLE",
          jobScript: "exit 0",
          withConfig: false,
        }),
      ].join("\n"),
    );
    expect(launch.stdout).toContain("LAUNCHED\tstarted");
    expect(existsSync(old)).toBeFalse();
    expect(existsSync(fresh)).toBeTrue();
  });

  test("settling an import lost with its job directory removes its partial file, and only then", () => {
    const workspace = scratch("opengeni-transfer-workspace-");
    const partialOf = (operationId: string) =>
      join(workspace, `.opengeni-download-${operationId}.tmp`);

    // Lost with the box's private directory: nothing will finish it.
    const lost = jobDir();
    const lostPartial = partialOf(lost.operationId);
    writeFileSync(lostPartial, "many gigabytes");
    expect(bash(workspaceTransferSettleScript({ partialPath: lostPartial })).exitCode).toBe(0);
    expect(existsSync(lostPartial)).toBeFalse();

    // Its job directory is still there (running or finished): kept.
    const present = jobDir();
    const presentPartial = partialOf(present.operationId);
    mkdirSync(present.dir, { mode: 0o700 });
    writeFileSync(join(present.dir, "status"), "0");
    writeFileSync(presentPartial, "bytes");
    bash(workspaceTransferSettleScript({ partialPath: presentPartial }));
    expect(existsSync(presentPartial)).toBeTrue();

    // A launch of the same operation is claiming its directory: kept.
    const claiming = jobDir();
    const claimingPartial = partialOf(claiming.operationId);
    const launcher = Bun.spawn(["sleep", "120"], { stdio: ["ignore", "ignore", "ignore"] });
    cleanups.push(() => launcher.kill("SIGKILL"));
    writeFileSync(`${claiming.dir}.launching`, `${launcher.pid} ${identity(launcher.pid)}`);
    writeFileSync(claimingPartial, "bytes");
    bash(workspaceTransferSettleScript({ partialPath: claimingPartial }));
    expect(existsSync(claimingPartial)).toBeTrue();

    // Only a regular file of exactly a partial file's name is removed.
    const linked = jobDir();
    const target = join(workspace, "kept.bin");
    writeFileSync(target, "kept");
    symlinkSync(target, partialOf(linked.operationId));
    bash(workspaceTransferSettleScript({ partialPath: partialOf(linked.operationId) }));
    expect(existsSync(partialOf(linked.operationId))).toBeTrue();
    const other = join(workspace, "report.pdf");
    writeFileSync(other, "kept");
    bash(workspaceTransferSettleScript({ partialPath: other }));
    bash(workspaceTransferSettleScript({ partialPath: "downloads/relative.tmp" }));
    expect(existsSync(other)).toBeTrue();
    expect(existsSync(target)).toBeTrue();
  });
});
