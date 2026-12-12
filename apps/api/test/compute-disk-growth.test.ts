import { afterEach, describe, expect, test } from "bun:test";
import {
  COMPUTE_DISK_GROWTH,
  COMPUTE_DISK_GROWTH_RETRY_MS,
  computeDiskGrowthTarget,
  createComputeDiskGrowth,
  type DiskHeartbeat,
} from "../src/sandbox/compute-disk-growth";
import {
  ComputeControlClient,
  ComputeControlError,
} from "../../../packages/runtime/src/sandbox/compute/control";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
// The default compute disk on staging: its image's length, about 7.5 GB.
const DEFAULT_DISK = 7_650 * MIB;

function heartbeat(totalBytes: number, freeBytes: number): DiskHeartbeat {
  return {
    metrics: {
      diskUsedBytes: String(totalBytes - freeBytes),
      diskTotalBytes: String(totalBytes),
    },
    capacity: { diskFreeBytes: String(freeBytes) },
  };
}

const sandboxAgent = { id: "enr-1", workspaceId: "ws-1", kind: "sandbox" };

type Counted = { name: string; labels?: Record<string, string> };

function recorder() {
  const counters: Counted[] = [];
  const logs: { level: string; message: string; fields: Record<string, unknown> }[] = [];
  return {
    counters,
    logs,
    outcomes: () => counters.map((c) => c.labels?.["outcome"]),
    observability: {
      info: (message: string, fields?: Record<string, unknown>) =>
        logs.push({ level: "info", message, fields: fields ?? {} }),
      warn: (message: string, fields?: Record<string, unknown>) =>
        logs.push({ level: "warn", message, fields: fields ?? {} }),
      incrementCounter: (counter: Counted) => counters.push(counter),
    } as never,
  };
}

describe("computeDiskGrowthTarget", () => {
  test("a disk with enough free asks for nothing", () => {
    expect(computeDiskGrowthTarget(heartbeat(DEFAULT_DISK, 3 * GIB), 32_768)).toBeNull();
    expect(computeDiskGrowthTarget(heartbeat(DEFAULT_DISK, 2 * GIB), 32_768)).toBeNull();
  });

  test("a disk short of free space asks for one step longer than it is", () => {
    expect(computeDiskGrowthTarget(heartbeat(DEFAULT_DISK, 2 * GIB - 1), 32_768)).toEqual({
      targetMib: 7_650 + COMPUTE_DISK_GROWTH.stepMib,
    });
  });

  test("the step stops at the cap, and a disk at the cap is reported as such", () => {
    expect(computeDiskGrowthTarget(heartbeat(30 * 1024 * MIB, GIB), 32_768)).toEqual({
      targetMib: 32_768,
    });
    expect(computeDiskGrowthTarget(heartbeat(32 * 1024 * MIB, GIB), 32_768)).toEqual({
      atCap: true,
    });
    expect(computeDiskGrowthTarget(heartbeat(DEFAULT_DISK, GIB), 4_096)).toEqual({ atCap: true });
  });

  test("free space falls back to the agent's own reading, and no size means no ask", () => {
    expect(
      computeDiskGrowthTarget(
        {
          metrics: { diskUsedBytes: "0", diskTotalBytes: String(DEFAULT_DISK) },
          capacity: { diskFreeBytes: String(GIB) },
        },
        32_768,
      ),
    ).toEqual({ targetMib: 7_650 + COMPUTE_DISK_GROWTH.stepMib });
    expect(computeDiskGrowthTarget({ capacity: { diskFreeBytes: "1" } }, 32_768)).toBeNull();
    expect(
      computeDiskGrowthTarget({ metrics: { diskUsedBytes: "0", diskTotalBytes: "0" } }, 32_768),
    ).toBeNull();
    expect(
      computeDiskGrowthTarget(
        {
          metrics: { diskUsedBytes: "0", diskTotalBytes: String(DEFAULT_DISK) },
          capacity: { diskFreeBytes: "0" },
        },
        32_768,
      ),
    ).toBeNull();
  });

  test("the step starts from the length compute gave, which a file system lagging it waits for", () => {
    // ext4 on a 15,842 MiB disk reports about 15,390 MiB.
    expect(computeDiskGrowthTarget(heartbeat(15_390 * MIB, GIB), 32_768, 15_842)).toEqual({
      targetMib: 15_842 + COMPUTE_DISK_GROWTH.stepMib,
    });
    expect(computeDiskGrowthTarget(heartbeat(DEFAULT_DISK, GIB), 32_768, 15_842)).toEqual({
      unchanged: true,
    });
    // ext4 on the 32,768 MiB cap reports about 32,145 MiB.
    expect(computeDiskGrowthTarget(heartbeat(32_145 * MIB, GIB), 32_768, 32_768)).toEqual({
      atCap: true,
    });
  });
});

describe("createComputeDiskGrowth", () => {
  test("a cap of 0 turns growth off", () => {
    expect(
      createComputeDiskGrowth({
        control: { growDisk: async () => ({}) as never },
        sandboxOf: async () => "sbx",
        maxMib: 0,
      }),
    ).toBeNull();
  });

  test("a short sandbox is grown once, without waiting, and then left alone a while", async () => {
    let clock = 1_000_000;
    const asks: { sandboxId: string; diskMib: number; timeoutMs?: number }[] = [];
    let release!: () => void;
    const answered = new Promise<void>((resolve) => (release = resolve));
    const seen = recorder();
    const growth = createComputeDiskGrowth({
      control: {
        growDisk: async (sandboxId, diskMib, options) => {
          asks.push({ sandboxId, diskMib, ...(options ?? {}) });
          await answered;
          return { config: { disk_mib: diskMib } } as never;
        },
      },
      sandboxOf: async ({ enrollmentId }) => `sbx-of-${enrollmentId}`,
      maxMib: 32_768,
      observability: seen.observability,
      now: () => clock,
    })!;

    // consider() returns before compute answers.
    growth.consider(sandboxAgent, heartbeat(DEFAULT_DISK, GIB));
    // Heartbeats while the ask is in flight do not ask again.
    growth.consider(sandboxAgent, heartbeat(DEFAULT_DISK, GIB / 2));
    await Bun.sleep(1);
    expect(asks).toEqual([
      {
        sandboxId: "sbx-of-enr-1",
        diskMib: 7_650 + 8_192,
        timeoutMs: COMPUTE_DISK_GROWTH.timeoutMs,
      },
    ]);
    expect(seen.outcomes()).toEqual([]);
    release();
    await growth.whenIdle();
    expect(seen.outcomes()).toEqual(["grown"]);
    expect(seen.counters[0]!.name).toBe("opengeni_compute_disk_growth_total");
    expect(seen.logs.some((l) => l.level === "info" && l.fields["diskMib"] === 15_842)).toBe(true);

    // The guest has not reported its longer disk yet: no new ask in the window.
    clock += COMPUTE_DISK_GROWTH_RETRY_MS.grown - 1;
    growth.consider(sandboxAgent, heartbeat(DEFAULT_DISK, GIB));
    await growth.whenIdle();
    expect(asks).toHaveLength(1);
    // After it, a disk still short asks for the next step.
    clock += 1;
    growth.consider(sandboxAgent, heartbeat(15_842 * MIB, GIB));
    await growth.whenIdle();
    expect(asks.map((a) => a.diskMib)).toEqual([15_842, 24_034]);
  });

  test("other enrollments, plenty of space and a sandbox at the cap never reach compute", async () => {
    const asks: number[] = [];
    const seen = recorder();
    const growth = createComputeDiskGrowth({
      control: { growDisk: async (_id, diskMib) => (asks.push(diskMib), {} as never) },
      sandboxOf: async () => "sbx",
      maxMib: 32_768,
      observability: seen.observability,
    })!;
    growth.consider({ ...sandboxAgent, kind: "machine" }, heartbeat(DEFAULT_DISK, GIB));
    growth.consider(sandboxAgent, heartbeat(DEFAULT_DISK, 5 * GIB));
    growth.consider({ ...sandboxAgent, id: "full" }, heartbeat(32_768 * MIB, GIB));
    growth.consider({ ...sandboxAgent, id: "full" }, heartbeat(32_768 * MIB, GIB));
    await growth.whenIdle();
    expect(asks).toEqual([]);
    expect(seen.outcomes()).toEqual(["at_cap"]);
  });

  test("a sandbox given the cap is not asked again, though its file system reports less", async () => {
    let clock = 0;
    const asks: number[] = [];
    const seen = recorder();
    const growth = createComputeDiskGrowth({
      control: {
        growDisk: async (_id, diskMib) => {
          asks.push(diskMib);
          return { config: { disk_mib: 32_768 } } as never;
        },
      },
      sandboxOf: async () => "sbx",
      maxMib: 32_768,
      observability: seen.observability,
      now: () => clock,
    })!;
    const atCap = heartbeat(32_145 * MIB, GIB);
    growth.consider(sandboxAgent, atCap);
    await growth.whenIdle();
    for (let minute = 1; minute <= 10; minute += 1) {
      clock = minute * 60_000;
      growth.consider(sandboxAgent, atCap);
      await growth.whenIdle();
    }
    expect(asks).toEqual([32_768]);
    expect(seen.outcomes()).toEqual(["grown", "at_cap"]);
  });

  test("a file system that has not grown to its longer disk is not asked for more", async () => {
    let clock = 0;
    const asks: number[] = [];
    const seen = recorder();
    const growth = createComputeDiskGrowth({
      control: {
        growDisk: async (_id, diskMib) => {
          asks.push(diskMib);
          return { config: { disk_mib: diskMib } } as never;
        },
      },
      sandboxOf: async () => "sbx",
      maxMib: 32_768,
      observability: seen.observability,
      now: () => clock,
    })!;
    growth.consider(sandboxAgent, heartbeat(DEFAULT_DISK, GIB));
    await growth.whenIdle();
    for (let minute = 1; minute <= 10; minute += 1) {
      clock = minute * 60_000;
      growth.consider(sandboxAgent, heartbeat(DEFAULT_DISK, GIB));
      await growth.whenIdle();
    }
    expect(asks).toEqual([15_842]);
    expect(seen.outcomes()).toEqual(["grown", ...Array(5).fill("unchanged")]);
    // Once it has grown and fills up, the next step starts from the given length.
    clock += COMPUTE_DISK_GROWTH_RETRY_MS.unchanged;
    growth.consider(sandboxAgent, heartbeat(15_390 * MIB, GIB));
    await growth.whenIdle();
    expect(asks).toEqual([15_842, 24_034]);
  });

  test("the sandbox lookup is bounded by a deadline", async () => {
    const bounds: { deadlineAtMs: number }[] = [];
    const growth = createComputeDiskGrowth({
      control: { growDisk: async () => ({}) as never },
      sandboxOf: async (_agent, bound) => (bounds.push(bound), "sbx"),
      maxMib: 32_768,
    })!;
    const before = Date.now();
    growth.consider(sandboxAgent, heartbeat(DEFAULT_DISK, GIB));
    await growth.whenIdle();
    expect(bounds).toHaveLength(1);
    expect(bounds[0]!.deadlineAtMs).toBeGreaterThanOrEqual(
      before + COMPUTE_DISK_GROWTH.lookupTimeoutMs,
    );
    expect(bounds[0]!.deadlineAtMs).toBeLessThanOrEqual(
      Date.now() + COMPUTE_DISK_GROWTH.lookupTimeoutMs,
    );
  });

  test("each refusal is logged, metered and asked again only after its own wait", async () => {
    for (const [kind, outcome] of [
      ["busy", "busy"],
      ["no_capacity", "no_capacity"],
      ["unavailable", "unavailable"],
      ["not_found", "not_found"],
      ["transport", "failed"],
    ] as const) {
      let clock = 0;
      let asks = 0;
      const seen = recorder();
      const growth = createComputeDiskGrowth({
        control: {
          growDisk: async () => {
            asks += 1;
            throw new ComputeControlError({ kind, status: 409, message: `refused: ${kind}` });
          },
        },
        sandboxOf: async () => "sbx",
        maxMib: 32_768,
        observability: seen.observability,
        now: () => clock,
      })!;
      growth.consider(sandboxAgent, heartbeat(DEFAULT_DISK, GIB));
      await growth.whenIdle();
      expect(seen.outcomes()).toEqual([outcome]);
      expect(seen.logs.find((l) => l.level === "warn")?.fields["outcome"]).toBe(outcome);
      clock = COMPUTE_DISK_GROWTH_RETRY_MS[outcome] - 1;
      growth.consider(sandboxAgent, heartbeat(DEFAULT_DISK, GIB));
      await growth.whenIdle();
      expect(asks).toBe(1);
      clock += 1;
      growth.consider(sandboxAgent, heartbeat(DEFAULT_DISK, GIB));
      await growth.whenIdle();
      expect(asks).toBe(2);
    }
    expect(COMPUTE_DISK_GROWTH_RETRY_MS.busy).toBeLessThan(
      COMPUTE_DISK_GROWTH_RETRY_MS.no_capacity,
    );
  });

  test("a failed lookup, an unknown sandbox and a throwing meter fail soft", async () => {
    let lookups = 0;
    const growth = createComputeDiskGrowth({
      control: {
        growDisk: async () => {
          throw new Error("never asked");
        },
      },
      sandboxOf: async ({ enrollmentId }) => {
        lookups += 1;
        if (enrollmentId === "broken") throw new Error("database is down");
        return null;
      },
      maxMib: 32_768,
      observability: {
        info: () => {},
        warn: () => {},
        incrementCounter: () => {
          throw new Error("meter broke");
        },
      } as never,
    })!;
    growth.consider({ ...sandboxAgent, id: "broken" }, heartbeat(DEFAULT_DISK, GIB));
    growth.consider({ ...sandboxAgent, id: "gone" }, heartbeat(DEFAULT_DISK, GIB));
    await growth.whenIdle();
    growth.consider({ ...sandboxAgent, id: "broken" }, heartbeat(DEFAULT_DISK, GIB));
    growth.consider({ ...sandboxAgent, id: "gone" }, heartbeat(DEFAULT_DISK, GIB));
    await growth.whenIdle();
    expect(lookups).toBe(2);
  });
});

// The real compute control client against a running fake control service.
describe("growing through the compute control client", () => {
  let server: ReturnType<typeof Bun.serve> | undefined;
  afterEach(() => {
    server?.stop(true);
    server = undefined;
  });

  function fakeControl(answer: (sandboxId: string, body: unknown) => Response) {
    const requests: { method: string; path: string; key: string | null; body: unknown }[] = [];
    server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        const body = await request.json().catch(() => null);
        requests.push({
          method: request.method,
          path: url.pathname,
          key: request.headers.get("x-api-key"),
          body,
        });
        const match = /^\/v1\/sandboxes\/([^/]+)\/grow-disk$/u.exec(url.pathname);
        if (request.method !== "POST" || !match) return new Response("no route", { status: 404 });
        return answer(decodeURIComponent(match[1]!), body);
      },
    });
    const control = new ComputeControlClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      apiKey: "test-key",
      requestTimeoutMs: 5_000,
      maxAttempts: 3,
      sleep: async () => {},
    });
    return { control, requests };
  }

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  test("posts the absolute length once and returns the sandbox", async () => {
    const { control, requests } = fakeControl((id, body) =>
      json(200, {
        id,
        image: "img",
        config: { disk_mib: (body as { disk_mib: number }).disk_mib },
        metadata: {},
        host: "h1",
        owner_epoch: 3,
        created_ms: 1,
      }),
    );
    const view = await control.growDisk("sbx/1", 15_842);
    expect(view.config["disk_mib"]).toBe(15_842);
    expect(requests).toEqual([
      {
        method: "POST",
        path: "/v1/sandboxes/sbx%2F1/grow-disk",
        key: "test-key",
        body: { disk_mib: 15_842 },
      },
    ]);
  });

  test("refusals keep their kind and are not retried by the client", async () => {
    for (const [status, code, kind] of [
      [409, "busy", "busy"],
      [503, "no_capacity", "no_capacity"],
      [503, "unavailable", "unavailable"],
      [404, "not_found", "not_found"],
    ] as const) {
      const { control, requests } = fakeControl(() =>
        json(status, { code, message: `refused ${code}` }),
      );
      const error = await control.growDisk("sbx", 15_842).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ComputeControlError);
      expect((error as ComputeControlError).kind).toBe(kind);
      expect(requests).toHaveLength(1);
      server?.stop(true);
    }
  });

  test("a heartbeat short of disk grows the sandbox through the running control service", async () => {
    let answer: "ok" | "busy" = "busy";
    const { control, requests } = fakeControl((id, body) =>
      answer === "busy"
        ? json(409, { code: "busy", message: "its host is saving it" })
        : json(200, {
            id,
            image: "img",
            config: { disk_mib: (body as { disk_mib: number }).disk_mib },
            metadata: {},
            host: "h1",
            owner_epoch: 3,
            created_ms: 1,
          }),
    );
    let clock = 0;
    const seen = recorder();
    const growth = createComputeDiskGrowth({
      control,
      sandboxOf: async () => "sbx-7",
      maxMib: 32_768,
      observability: seen.observability,
      now: () => clock,
    })!;
    growth.consider(sandboxAgent, heartbeat(DEFAULT_DISK, GIB));
    await growth.whenIdle();
    clock += COMPUTE_DISK_GROWTH_RETRY_MS.busy;
    answer = "ok";
    growth.consider(sandboxAgent, heartbeat(DEFAULT_DISK, GIB));
    await growth.whenIdle();
    expect(requests.map((r) => [r.path, r.body])).toEqual([
      ["/v1/sandboxes/sbx-7/grow-disk", { disk_mib: 15_842 }],
      ["/v1/sandboxes/sbx-7/grow-disk", { disk_mib: 15_842 }],
    ]);
    expect(seen.outcomes()).toEqual(["busy", "grown"]);
  });
});
