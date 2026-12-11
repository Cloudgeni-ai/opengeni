import { describe, expect, test } from "bun:test";
import {
  alignerThreads,
  MemoryBudget,
  speakerDetectionBytes,
  workerCpuCount,
  workerMemoryBytes,
} from "../src/activities/recording-memory";
import { alignerServeCommand } from "../src/activities/recording-speakers";
import { availableParallelism, totalmem } from "node:os";

const MIB = 1024 * 1024;

const files = (entries: Record<string, string>) => (path: string) => {
  const text = entries[path];
  if (text === undefined) throw new Error("ENOENT");
  return text;
};

describe("the aligner's CPU", () => {
  test("is the container's CPU limit when it has one, else the machine's", () => {
    const machine = availableParallelism();
    expect(workerCpuCount(files({ "/sys/fs/cgroup/cpu.max": "400000 100000\n" }))).toBe(
      Math.min(machine, 4),
    );
    // A fraction of a CPU still counts as one.
    expect(workerCpuCount(files({ "/sys/fs/cgroup/cpu.max": "50000 100000\n" }))).toBe(1);
    expect(workerCpuCount(files({ "/sys/fs/cgroup/cpu.max": "max 100000\n" }))).toBe(machine);
    // A container in the host's cgroup namespace finds its own cgroup, and
    // the tightest limit above it counts.
    expect(
      workerCpuCount(
        files({
          "/proc/self/cgroup": "0::/kubepods/pod1/c1\n",
          "/sys/fs/cgroup/kubepods/pod1/c1/cpu.max": "max 100000\n",
          "/sys/fs/cgroup/kubepods/pod1/cpu.max": "200000 100000\n",
          "/sys/fs/cgroup/kubepods/cpu.max": "400000 100000\n",
        }),
      ),
    ).toBe(Math.min(machine, 2));
    expect(
      workerCpuCount(
        files({
          "/proc/self/cgroup": "0::/\n",
          "/sys/fs/cgroup/cpu.max": "300000 100000\n",
        }),
      ),
    ).toBe(Math.min(machine, 3));
    expect(
      workerCpuCount(
        files({
          "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "200000",
          "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000",
        }),
      ),
    ).toBe(Math.min(machine, 2));
    expect(
      workerCpuCount(
        files({
          "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "-1",
          "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000",
        }),
      ),
    ).toBe(machine);
    expect(workerCpuCount(files({}))).toBe(machine);
  });

  test("a hybrid host without v2 controllers uses cgroup v1", () => {
    const machine = availableParallelism();
    expect(
      workerCpuCount(
        files({
          "/proc/self/cgroup": "4:cpu,cpuacct:/docker/c1\n0::/docker/c1\n",
          "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "200000",
          "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000",
        }),
      ),
    ).toBe(Math.min(machine, 2));
  });

  test("on cgroup v1, finds the tightest quota on its own cgroup and the ones above it", () => {
    const machine = availableParallelism();
    expect(
      workerCpuCount(
        files({
          "/proc/self/cgroup":
            "5:memory:/system.slice/w.service\n4:cpu,cpuacct:/system.slice/w.service\n",
          "/sys/fs/cgroup/cpu/system.slice/w.service/cpu.cfs_quota_us": "-1",
          "/sys/fs/cgroup/cpu/system.slice/w.service/cpu.cfs_period_us": "100000",
          "/sys/fs/cgroup/cpu/system.slice/cpu.cfs_quota_us": "200000",
          "/sys/fs/cgroup/cpu/system.slice/cpu.cfs_period_us": "100000",
          "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "-1",
          "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000",
        }),
      ),
    ).toBe(Math.min(machine, 2));
  });

  test("a cgroup path outside the namespace counts as the root", () => {
    const machine = availableParallelism();
    expect(
      workerCpuCount(
        files({
          "/proc/self/cgroup": "0::/../../kubepods/pod1\n",
          "/sys/fs/cgroup/kubepods/pod1/cpu.max": "100000 100000\n",
          "/sys/fs/cgroup/cpu.max": "300000 100000\n",
        }),
      ),
    ).toBe(Math.min(machine, 3));
  });

  test("leaves one CPU for the worker's own work", () => {
    expect(alignerThreads(4)).toBe(3);
    expect(alignerThreads(2)).toBe(1);
    expect(alignerThreads(1)).toBe(1);
  });

  test("the aligner runs at lower priority with bounded threads", () => {
    const config = { binaryPath: "/bin/speakers", modelsDir: "/models" };
    const nice = ["/usr/bin/nice", "-n", "10"];
    const command = alignerServeCommand(config, 1, nice);
    expect(command.slice(0, 4)).toEqual([...nice, "/bin/speakers"]);
    expect(command[command.indexOf("--threads") + 1]).toBe(String(alignerThreads()));
    expect(alignerServeCommand({ ...config, threads: 2 }, 2, [])).toEqual([
      "/bin/speakers",
      "align-serve",
      "--models",
      "/models",
      "--sessions",
      "2",
      "--threads",
      "2",
    ]);
  });
});

describe("the speaker models' memory", () => {
  test("is the container's limit when it has one, else the machine's", () => {
    expect(workerMemoryBytes(files({ "/sys/fs/cgroup/memory.max": "2147483648\n" }))).toBe(
      2 * 1024 * MIB,
    );
    expect(workerMemoryBytes(files({ "/sys/fs/cgroup/memory.max": "max\n" }))).toBe(totalmem());
    // cgroup v1 writes no limit as a huge number.
    expect(
      workerMemoryBytes(
        files({ "/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712" }),
      ),
    ).toBe(totalmem());
    expect(
      workerMemoryBytes(files({ "/sys/fs/cgroup/memory/memory.limit_in_bytes": "1073741824" })),
    ).toBe(1024 * MIB);
    expect(workerMemoryBytes(files({}))).toBe(totalmem());
  });

  test("finds the tightest limit on its own cgroup and the ones above it", () => {
    const own = {
      "/proc/self/cgroup": "0::/kubepods/pod1/c1\n",
      "/sys/fs/cgroup/kubepods/pod1/c1/memory.max": "max\n",
      "/sys/fs/cgroup/kubepods/pod1/memory.max": "1073741824\n",
      "/sys/fs/cgroup/kubepods/memory.max": "2147483648\n",
    };
    expect(workerMemoryBytes(files(own))).toBe(Math.min(totalmem(), 1024 * MIB));
    // A path outside the namespace counts as the root.
    expect(
      workerMemoryBytes(
        files({
          "/proc/self/cgroup": "0::/../kubepods/pod1\n",
          "/sys/fs/cgroup/kubepods/pod1/memory.max": "536870912\n",
          "/sys/fs/cgroup/memory.max": "2147483648\n",
        }),
      ),
    ).toBe(Math.min(totalmem(), 2 * 1024 * MIB));
    // On cgroup v1 too, a systemd-scoped worker finds its own limit.
    expect(
      workerMemoryBytes(
        files({
          "/proc/self/cgroup": "9:memory:/system.slice/w.service\n4:cpu,cpuacct:/\n",
          "/sys/fs/cgroup/memory/system.slice/w.service/memory.limit_in_bytes": "536870912",
          "/sys/fs/cgroup/memory/system.slice/memory.limit_in_bytes": "1073741824",
          "/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712",
        }),
      ),
    ).toBe(Math.min(totalmem(), 512 * MIB));
    // Only a plain whole number is a limit.
    for (const text of ["1e9", "0x40000000", "-1", "1073741824.5", "", "max"])
      expect(workerMemoryBytes(files({ "/sys/fs/cgroup/memory.max": `${text}\n` }))).toBe(
        totalmem(),
      );
    // Hybrid: no v2 memory controller, so cgroup v1.
    expect(
      workerMemoryBytes(
        files({
          "/proc/self/cgroup": "9:memory:/docker/c1\n0::/docker/c1\n",
          "/sys/fs/cgroup/memory/memory.limit_in_bytes": "1073741824",
        }),
      ),
    ).toBe(Math.min(totalmem(), 1024 * MIB));
  });

  test("grow a little with the length of the audio", () => {
    expect(speakerDetectionBytes(0)).toBe(650 * MIB);
    expect(speakerDetectionBytes(50 * 60_000)).toBe(800 * MIB);
    expect(speakerDetectionBytes(undefined)).toBe(speakerDetectionBytes(2 * 60 * 60_000));
  });
});

describe("a memory budget", () => {
  test("lets jobs in while they fit, and the next one in as one finishes", async () => {
    const budget = new MemoryBudget(1_000);
    const first = await budget.take(600);
    const order: string[] = [];
    const second = budget.take(600).then((release) => {
      order.push("second");
      return release;
    });
    const third = budget.take(300).then((release) => {
      order.push("third");
      return release;
    });
    await Bun.sleep(5);
    // The third would fit, but waits its turn behind the second.
    expect(order).toEqual([]);
    first();
    first();
    const releaseSecond = await second;
    const releaseThird = await third;
    expect(order).toEqual(["second", "third"]);
    expect(budget.outBytes).toBe(900);
    releaseSecond();
    releaseThird();
    expect(budget.outBytes).toBe(0);
  });

  test("always runs one job, even one larger than the whole budget", async () => {
    const budget = new MemoryBudget(1_000);
    const release = await budget.take(5_000);
    expect(budget.outBytes).toBe(5_000);
    expect(budget.takeIfFree(1)).toBeNull();
    release();
    expect(budget.takeIfFree(1_000)).not.toBeNull();
  });

  test("tells an idle holder when a job starts waiting", async () => {
    const budget = new MemoryBudget(100);
    const hold = await budget.take(80);
    let told = 0;
    const stop = budget.whenWanted(() => (told += 1));
    expect(budget.wanted).toBe(false);
    const waiting = budget.take(50);
    expect(budget.wanted).toBe(true);
    expect(told).toBe(1);
    stop();
    hold();
    (await waiting)();
    expect(budget.wanted).toBe(false);
    expect(told).toBe(1);
  });

  test("drops a job stopped while it waits", async () => {
    const budget = new MemoryBudget(1_000);
    const release = await budget.take(800);
    const controller = new AbortController();
    const waiting = budget.take(800, controller.signal);
    const after = budget.take(100);
    controller.abort(new Error("stopped"));
    await expect(waiting).rejects.toThrow("stopped");
    // The one behind it no longer waits for it.
    (await after)();
    release();
    expect(budget.outBytes).toBe(0);
  });
});
