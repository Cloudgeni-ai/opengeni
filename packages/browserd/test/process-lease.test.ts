import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extendProcessLease,
  handOffProcessLease,
  holdProcessLease,
  processGuardCommand,
  processGuardTools,
  type ProcessGuardTools,
} from "../src/process-lease";

const unix = process.platform === "linux" || process.platform === "darwin";
const guardTest = unix ? test : test.skip;

// Leases live 1.5 s, renew every 200 ms; the guard polls every 100 ms and
// stops its targets after 3 expired polls in a row.
const TIMING = "1500,200,100,3";
let previousTiming: string | undefined;
let directory: string;
const started: number[] = [];

beforeAll(async () => {
  previousTiming = process.env.OPENGENI_BROWSERD_TEST_LEASE_TIMING;
  process.env.OPENGENI_BROWSERD_TEST_LEASE_TIMING = TIMING;
  directory = await mkdtemp(join(tmpdir(), "ogb-process-lease-"));
});

afterAll(async () => {
  if (previousTiming === undefined) delete process.env.OPENGENI_BROWSERD_TEST_LEASE_TIMING;
  else process.env.OPENGENI_BROWSERD_TEST_LEASE_TIMING = previousTiming;
  for (const pid of started) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  }
  await rm(directory, { recursive: true, force: true });
});

/** A process leading its own group, like a managed browser. */
function target(script = "exec sleep 1000"): number {
  const child = spawn("/bin/sh", ["-c", script], { detached: true, stdio: "ignore" });
  child.unref();
  started.push(child.pid!);
  return child.pid!;
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== "linux") return true;
  // A zombie this test has not reaped is gone.
  try {
    const stat = require("node:fs").readFileSync(`/proc/${pid}/stat`, "utf8") as string;
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return false;
  }
}

/** Whether any process of the group still runs; zombies that whoever
 * inherited them has not reaped yet are gone. */
function groupRunning(pgid: number): boolean {
  if (process.platform !== "linux") {
    try {
      process.kill(-pgid, 0);
      return true;
    } catch {
      return false;
    }
  }
  const fs = require("node:fs") as typeof import("node:fs");
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^[0-9]+$/u.test(entry)) continue;
    let stat: string;
    try {
      stat = fs.readFileSync(`/proc/${entry}/stat`, "utf8");
    } catch {
      continue;
    }
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields[0] !== "Z" && Number(fields[2]) === pgid) return true;
  }
  return false;
}

async function groupEndsWithin(pgid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (groupRunning(pgid) && Date.now() < deadline) await Bun.sleep(50);
  return !groupRunning(pgid);
}

async function exitsWithin(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!running(pid)) return true;
    await Bun.sleep(50);
  }
  return !running(pid);
}

async function shells(): Promise<ProcessGuardTools[]> {
  const tools = (await processGuardTools())!;
  // macOS runs /bin/sh as bash; Debian-family Linux as dash.
  const others = ["/bin/bash", "/usr/bin/dash", "/bin/dash"].filter(
    (shell) => shell !== tools.shell && require("node:fs").existsSync(shell),
  );
  return [tools, ...others.slice(0, 1).map((shell) => ({ ...tools, shell }))];
}

function guard(
  tools: ProcessGuardTools,
  input: { leasePath: string; recordPath?: string; pids: number[] },
) {
  const [command, ...args] = processGuardCommand(tools, {
    ...input,
    pids: input.pids.map(String),
  });
  return Bun.spawn([command!, ...args], { stdout: "ignore", stderr: "pipe" });
}

async function scenario(name: string): Promise<string> {
  const path = join(directory, `${name}-${crypto.randomUUID()}`);
  await Bun.write(join(path, ".keep"), "");
  return path;
}

guardTest(
  "a held lease keeps its process; once released, the guard stops it",
  async () => {
    for (const tools of await shells()) {
      const path = await scenario("held");
      const lease = join(path, "browser-lease");
      const hold = await holdProcessLease(lease, 60_000);
      expect(Number((await readFile(lease, "utf8")).trim())).toBeGreaterThan(Date.now());
      const pid = target();
      const watcher = guard(tools, { leasePath: lease, pids: [pid] });
      // Several lease lifetimes pass while the lease is renewed.
      await Bun.sleep(3_500);
      expect(running(pid)).toBe(true);
      hold.release();
      expect(await exitsWithin(pid, 4_000)).toBe(true);
      expect(await watcher.exited).toBe(0);
    }
  },
  30_000,
);

guardTest(
  "a process whose lease file disappears is stopped",
  async () => {
    for (const tools of await shells()) {
      const path = await scenario("missing");
      const lease = join(path, "browser-lease");
      await writeFile(lease, `${Date.now() + 60_000}\n`);
      const pid = target();
      const watcher = guard(tools, { leasePath: lease, pids: [pid] });
      await Bun.sleep(500);
      expect(running(pid)).toBe(true);
      // Its state directory was deleted.
      await rm(lease);
      expect(await exitsWithin(pid, 3_000)).toBe(true);
      expect(await watcher.exited).toBe(0);
      expect(await new Response(watcher.stderr).text()).toBe("");
    }
  },
  30_000,
);

guardTest(
  "a guard that never sees a lease leaves its process alone",
  async () => {
    for (const tools of await shells()) {
      const path = await scenario("unwritten");
      // Its controller could not write the lease (a full or read-only disk).
      const pid = target();
      const watcher = guard(tools, { leasePath: join(path, "browser-lease"), pids: [pid] });
      await Bun.sleep(1_500);
      expect(running(pid)).toBe(true);
      process.kill(pid, "SIGKILL");
      expect(await watcher.exited).toBe(0);
    }
  },
  30_000,
);

guardTest(
  "a member a stopped target leaves in its process group is killed",
  async () => {
    const path = await scenario("leftover");
    const lease = join(path, "browser-lease");
    await writeFile(lease, `${Date.now() - 1}\n`);
    // The leader exits on SIGTERM; a helper it started ignores it.
    const pid = target("(trap '' TERM; exec sleep 1000) & sleep 1000; :");
    await Bun.sleep(200);
    const watcher = guard((await processGuardTools())!, { leasePath: lease, pids: [pid] });
    expect(await exitsWithin(pid, 3_000)).toBe(true);
    expect(await watcher.exited).toBe(0);
    // Nothing of the group is left.
    expect(await groupEndsWithin(pid, 3_000)).toBe(true);
  },
  30_000,
);

guardTest(
  "a handed-off browser follows its record: a wait hold extends it, and an adopter that predates leases keeps it",
  async () => {
    for (const tools of await shells()) {
      const path = await scenario("handoff");
      const lease = join(path, "browser-lease");
      const record = join(path, "detached-browser.json");
      const now = Date.now();
      await handOffProcessLease(lease, {
        expiresAt: now - 1_000,
        handoff: { idleMs: 1_000, waitHoldMaxMs: 60 * 60_000 },
      });
      expect(await readFile(lease, "utf8")).toBe(`${now - 1_000} handoff 1000 3600000\n`);
      // As a successor's wait hold leaves it: idle from the hold's end.
      await writeFile(
        record,
        JSON.stringify({
          version: 1,
          browserSessionId: "x",
          lastUsedAt: now,
          waitHoldUntil: now + 2_000,
          process: { pid: 1 },
        }),
      );
      const held = target();
      const heldWatcher = guard(tools, { leasePath: lease, recordPath: record, pids: [held] });
      await Bun.sleep(2_000);
      expect(running(held)).toBe(true);
      expect(await exitsWithin(held, 4_000)).toBe(true);
      expect(await heldWatcher.exited).toBe(0);

      // The record is gone but the lease was never renewed: an older
      // controller adopted the browser. The guard leaves it alone...
      await rm(record);
      const adopted = target();
      const adoptedWatcher = guard(tools, {
        leasePath: lease,
        recordPath: record,
        pids: [adopted],
      });
      await Bun.sleep(1_500);
      expect(running(adopted)).toBe(true);
      // ...until a lease is written again and lapses.
      await writeFile(lease, `${Date.now() - 1}\n`);
      expect(await exitsWithin(adopted, 3_000)).toBe(true);
      expect(await adoptedWatcher.exited).toBe(0);
    }
  },
  30_000,
);

guardTest(
  "a lease that cannot be written leaves a starting process alone and an adopted one guarded as before",
  async () => {
    const tools = (await processGuardTools())!;
    const path = await scenario("unwritable");
    const lease = join(path, "browser-lease");
    const record = join(path, "detached-browser.json");
    // A write that fails (a full or read-only disk).
    await mkdir(`${lease}.${process.pid}.tmp`);

    // Starting: an earlier launch's expired lease is removed first.
    await writeFile(lease, `${Date.now() - 60_000}\n`);
    const starting = await holdProcessLease(lease, 60_000, { starting: true });
    expect(existsSync(lease)).toBe(false);
    const fresh = target();
    const freshWatcher = guard(tools, { leasePath: lease, pids: [fresh] });
    await Bun.sleep(1_500);
    expect(running(fresh)).toBe(true);
    starting.release();
    process.kill(fresh, "SIGKILL");
    expect(await freshWatcher.exited).toBe(0);

    // Adopting: the handoff lease its guard follows stays, and the successor
    // removing the record makes the guard stand down.
    await rm(`${lease}.${process.pid}.tmp`, { recursive: true });
    await handOffProcessLease(lease, {
      expiresAt: Date.now() - 1_000,
      handoff: { idleMs: 0, waitHoldMaxMs: 0 },
    });
    await writeFile(record, JSON.stringify({ version: 1, lastUsedAt: Date.now() + 2_000 }));
    const adopted = target();
    const adoptedWatcher = guard(tools, { leasePath: lease, recordPath: record, pids: [adopted] });
    await Bun.sleep(300);
    await mkdir(`${lease}.${process.pid}.tmp`);
    const adopting = await holdProcessLease(lease, 60_000);
    expect(existsSync(lease)).toBe(true);
    await rm(record);
    await Bun.sleep(2_500);
    expect(running(adopted)).toBe(true);
    adopting.release();
    process.kill(adopted, "SIGKILL");
    expect(await adoptedWatcher.exited).toBe(0);
  },
  30_000,
);

guardTest(
  "a target that ignores SIGTERM is killed with its process group",
  async () => {
    const path = await scenario("stubborn");
    const lease = join(path, "browser-lease");
    await writeFile(lease, `${Date.now() - 1}\n`);
    const pid = target("trap '' TERM; sleep 1000 & wait");
    await Bun.sleep(200);
    const watcher = guard((await processGuardTools())!, { leasePath: lease, pids: [pid] });
    await Bun.sleep(2_000);
    // SIGTERM was ignored; the guard waits before it kills.
    expect(running(pid)).toBe(true);
    expect(await exitsWithin(pid, 15_000)).toBe(true);
    expect(await watcher.exited).toBe(0);
    // Nothing of the group is left.
    expect(await groupEndsWithin(pid, 3_000)).toBe(true);
  },
  30_000,
);

guardTest(
  "a lease released with its file removed stops what its guard still watches",
  async () => {
    const path = await scenario("removed");
    const lease = join(path, "process-lease");
    const hold = await holdProcessLease(lease, 60_000);
    const pid = target();
    const watcher = guard((await processGuardTools())!, { leasePath: lease, pids: [pid] });
    await Bun.sleep(500);
    expect(running(pid)).toBe(true);
    // Its controller could not stop it.
    hold.release({ remove: true });
    expect(await exitsWithin(pid, 3_000)).toBe(true);
    expect(existsSync(lease)).toBe(false);
    expect(await watcher.exited).toBe(0);
  },
  30_000,
);

guardTest(
  "the guard exits without signalling once its target is gone",
  async () => {
    const path = await scenario("gone");
    const lease = join(path, "browser-lease");
    const hold = await holdProcessLease(lease, 60_000);
    const pid = target();
    const watcher = guard((await processGuardTools())!, { leasePath: lease, pids: [pid] });
    process.kill(pid, "SIGKILL");
    expect(await watcher.exited).toBe(0);
    hold.release();
  },
  10_000,
);

guardTest("a handoff replaces the renewing holder's lease and is not overwritten", async () => {
  const path = await scenario("replace");
  const lease = join(path, "browser-lease");
  await holdProcessLease(lease, 60_000);
  await handOffProcessLease(lease, { expiresAt: 1234, handoff: null });
  await Bun.sleep(600);
  expect(await readFile(lease, "utf8")).toBe("1234\n");
});

guardTest("a wait extends a held lease, and once more one a killed controller left", async () => {
  const path = await scenario("wait");
  const lease = join(path, "browser-lease");
  const until = Date.now() + 60_000;
  // Held: renewed to the wait's end plus the lease lifetime (1.5 s here).
  const hold = await holdProcessLease(lease, 60_000);
  await extendProcessLease(lease, until, 60_000);
  expect(Number(await readFile(lease, "utf8"))).toBe(until + 1_500);
  await Bun.sleep(400);
  expect(Number(await readFile(lease, "utf8"))).toBe(until + 1_500);
  hold.release();

  // Not held (its controller was killed): extended once, never shortened.
  await writeFile(lease, `${Date.now()}\n`);
  await extendProcessLease(lease, until, 60_000);
  expect(await readFile(lease, "utf8")).toBe(`${until + 1_500}\n`);
  await extendProcessLease(lease, until - 30_000, 60_000);
  expect(await readFile(lease, "utf8")).toBe(`${until + 1_500}\n`);

  // A handed-off browser's lease follows its record; a missing one stays so.
  await writeFile(lease, "1234 handoff 1000 2000\n");
  await extendProcessLease(lease, until, 60_000);
  expect(await readFile(lease, "utf8")).toBe("1234 handoff 1000 2000\n");
  await rm(lease);
  await extendProcessLease(lease, until, 60_000);
  expect(existsSync(lease)).toBe(false);
});

guardTest(
  "a group whose leader exits before its lease lapses is still stopped",
  async () => {
    for (const tools of await shells()) {
      const path = await scenario("leaderless");
      const lease = join(path, "process-lease");
      await writeFile(lease, `${Date.now() + 60_000}\n`);
      const pid = target("sleep 1000 & wait");
      await Bun.sleep(200);
      const watcher = guard(tools, { leasePath: lease, pids: [pid] });
      await Bun.sleep(300);
      // The leader crashes; a child it started stays in its group.
      process.kill(pid, "SIGKILL");
      expect(await exitsWithin(pid, 2_000)).toBe(true);
      await Bun.sleep(1_000);
      expect(groupRunning(pid)).toBe(true);
      expect(watcher.exitCode).toBeNull();
      await writeFile(lease, `${Date.now() - 1}\n`);
      expect(await groupEndsWithin(pid, 5_000)).toBe(true);
      expect(await watcher.exited).toBe(0);
    }
  },
  30_000,
);

guardTest(
  "a guard in its target's group, as a launch wrapper starts it, still stops a leaderless group",
  async () => {
    const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
    for (const tools of await shells()) {
      const path = await scenario("wrapper");
      const lease = join(path, "browser-lease");
      await writeFile(lease, `${Date.now() + 60_000}\n`);
      const command = processGuardCommand(tools, { leasePath: lease, pids: [] })
        .map(quote)
        .join(" ");
      const wrapper = (rest: string) =>
        target(`( ${command} "$$" </dev/null >/dev/null 2>&1 & )\n${rest}`);

      // Alone in the group once its target exits, the guard exits too.
      const alone = wrapper("exec sleep 1000");
      await Bun.sleep(300);
      process.kill(alone, "SIGKILL");
      expect(await groupEndsWithin(alone, 2_000)).toBe(true);

      // The browser crashes; a child it started stays in its group.
      const pid = wrapper("sleep 1000 &\nexec sleep 1000");
      await Bun.sleep(300);
      process.kill(pid, "SIGKILL");
      expect(await exitsWithin(pid, 2_000)).toBe(true);
      await Bun.sleep(1_000);
      expect(groupRunning(pid)).toBe(true);
      await writeFile(lease, `${Date.now() - 1}\n`);
      expect(await groupEndsWithin(pid, 5_000)).toBe(true);
    }
  },
  30_000,
);
