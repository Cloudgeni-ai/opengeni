import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  dataLimitEnforced,
  inUserNamespace,
  limitDataMemory,
  startSupervisor,
  supervisorOptionsFromEnv,
  USER_NAMESPACE_MISSING,
  type Supervisor,
  type SupervisorOptions,
} from "../runtime/supervisor";

/**
 * A stand-in for workerd: one thread, `/hang` never yields, `/exit` exits;
 * `/_control/*` records the supervisor's calls made with its key.
 */
const CHILD = `
let active = 0;
const calls = [];
const server = Bun.serve({
  port: Number(process.env.CHILD_PORT),
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/_control/")) {
      if (request.headers.get("x-opengeni-runner-control") !== process.env.APP_RUNNER_CONTROL_KEY)
        return new Response("no", { status: 401 });
      calls.push(path.slice(10));
      return Response.json({ ok: true, active });
    }
    if (path === "/calls") return Response.json(calls);
    if (path === "/hang") { while (true) {} }
    if (path === "/exit") setTimeout(() => process.exit(3), 10);
    if (path === "/busy") active += 1;
    if (path === "/idle") active -= 1;
    if (path === "/healthz") return Response.json({ ok: true, active });
    return new Response("ok");
  },
});
process.on("SIGTERM", () => process.exit(0));
`;

let dir = "";
let supervisor: Supervisor | null = null;

afterEach(async () => {
  await supervisor?.stop("SIGKILL");
  supervisor = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function until(check: () => boolean | Promise<boolean>, ms: number): Promise<number> {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (await check()) return Date.now() - started;
    await Bun.sleep(50);
  }
  throw new Error("timed out");
}

function start(port: number, extra: Partial<SupervisorOptions> = {}): Supervisor {
  dir = mkdtempSync(join(tmpdir(), "app-runtime-supervisor-"));
  writeFileSync(join(dir, "child.ts"), CHILD);
  return startSupervisor({
    command: [process.execPath, join(dir, "child.ts")],
    env: { CHILD_PORT: String(port) },
    probeUrl: `http://127.0.0.1:${port}/healthz`,
    stallMs: 2_000,
    probeIntervalMs: 200,
    healthPort: 0,
    log: () => {},
    ...extra,
  });
}

const freePort = () => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  return port;
};

describe("app runtime supervisor", () => {
  test("kills a child that stops answering and starts it again", async () => {
    const port = freePort();
    supervisor = start(port);
    await until(() => supervisor!.ready, 10_000);
    const health = await fetch(`http://127.0.0.1:${supervisor.healthPort}/readyz`);
    expect(health.status).toBe(200);
    void fetch(`http://127.0.0.1:${port}/hang`).catch(() => {});
    await until(() => !supervisor!.ready, 5_000);
    const back = await until(() => supervisor!.restarts === 1 && supervisor!.ready, 10_000);
    // Stall threshold (2 s) plus a restart, not a back-off.
    expect(back).toBeLessThan(6_000);
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
  }, 20_000);

  test("restarts a child that exits", async () => {
    const port = freePort();
    supervisor = start(port);
    await until(() => supervisor!.ready, 10_000);
    await fetch(`http://127.0.0.1:${port}/exit`);
    await until(() => supervisor!.restarts === 1 && supervisor!.ready, 10_000);
    expect((await fetch(`http://127.0.0.1:${supervisor.healthPort}/livez`)).status).toBe(200);
  }, 20_000);

  test("restarts a child over its memory budget once its runs finish", async () => {
    const port = freePort();
    let rss = 10;
    supervisor = start(port, { recycleAtBytes: 100, drainMs: 10_000, readRssBytes: () => rss });
    await until(() => supervisor!.ready, 10_000);
    await fetch(`http://127.0.0.1:${port}/busy`);
    rss = 1_000;
    // Out of the Service at once, but the run in progress keeps its process.
    await until(() => !supervisor!.ready, 5_000);
    await Bun.sleep(600);
    expect(supervisor.restarts).toBe(0);
    rss = 10;
    await fetch(`http://127.0.0.1:${port}/idle`);
    await until(() => supervisor!.restarts === 1 && supervisor!.ready, 10_000);
  }, 20_000);

  test("a memory restart waits no longer than the drain time", async () => {
    const port = freePort();
    let rss = 10;
    supervisor = start(port, {
      recycleAtBytes: 100,
      drainMs: 60_000,
      recycleDrainMs: 500,
      readRssBytes: () => rss,
    });
    await until(() => supervisor!.ready, 10_000);
    await fetch(`http://127.0.0.1:${port}/busy`);
    rss = 1_000;
    const waited = await until(() => supervisor!.restarts === 1, 5_000);
    expect(waited).toBeLessThan(2_000);
    rss = 10;
    await until(() => supervisor!.ready, 10_000);
  }, 20_000);

  test("arms each child with its own key once it answers, and drains it before a memory restart", async () => {
    const port = freePort();
    let rss = 10;
    supervisor = start(port, {
      controlUrl: `http://127.0.0.1:${port}/_control`,
      recycleAtBytes: 100,
      recycleDrainMs: 10_000,
      readRssBytes: () => rss,
    });
    await until(() => supervisor!.ready, 10_000);
    expect(await (await fetch(`http://127.0.0.1:${port}/calls`)).json()).toEqual(["arm"]);
    await fetch(`http://127.0.0.1:${port}/busy`);
    rss = 1_000;
    await until(() => !supervisor!.ready, 5_000);
    await until(
      async () =>
        JSON.stringify(await (await fetch(`http://127.0.0.1:${port}/calls`)).json()) ===
        '["arm","drain"]',
      5_000,
    );
    expect(supervisor.restarts).toBe(0);
    rss = 10;
    await fetch(`http://127.0.0.1:${port}/idle`);
    await until(() => supervisor!.restarts === 1 && supervisor!.ready, 10_000);
    // The new child got a new key (the old one's calls are gone) and was armed again.
    expect(await (await fetch(`http://127.0.0.1:${port}/calls`)).json()).toEqual(["arm"]);
  }, 20_000);

  test("a child that can't be armed never becomes ready", async () => {
    const port = freePort();
    supervisor = start(port, { controlUrl: `http://127.0.0.1:${freePort()}/_control` });
    await Bun.sleep(1_000);
    expect(supervisor.ready).toBe(false);
  }, 20_000);

  test("restarts a child whose writable memory nears its cap, even with little resident", async () => {
    const port = freePort();
    let data = 0;
    supervisor = start(port, {
      recycleAtBytes: 1_000_000_000,
      readRssBytes: () => 10,
      dataBudgetBytes: 1,
      limitData: () => 500 * 1024 * 1024,
      readDataBytes: () => data,
    });
    await until(() => supervisor!.ready, 10_000);
    data = 400 * 1024 * 1024;
    await Bun.sleep(600);
    expect(supervisor.restarts).toBe(0);
    data = 450 * 1024 * 1024;
    await until(() => supervisor!.restarts === 1, 5_000);
    data = 0;
    await until(() => supervisor!.ready, 10_000);
  }, 20_000);

  test("stopping waits for runs in progress, up to the drain time", async () => {
    const port = freePort();
    supervisor = start(port, { drainMs: 10_000 });
    await until(() => supervisor!.ready, 10_000);
    await fetch(`http://127.0.0.1:${port}/busy`);
    await Bun.sleep(400);
    let stopped = false;
    const stopping = supervisor.stop("SIGTERM").then(() => {
      stopped = true;
    });
    await Bun.sleep(700);
    expect(stopped).toBe(false);
    await fetch(`http://127.0.0.1:${port}/idle`);
    await stopping;
    supervisor = null;
  }, 20_000);

  test("caps the child's writable memory once it answers", async () => {
    const port = freePort();
    const limited: Array<{ pid: number; limit: number | null }> = [];
    supervisor = start(port, {
      dataBudgetBytes: 256 * 1024 * 1024,
      limitData: (pid, budget) => {
        const limit = limitDataMemory(pid, budget);
        limited.push({ pid, limit });
        return limit;
      },
    });
    await until(() => supervisor!.ready, 10_000);
    expect(limited).toHaveLength(1);
    const { pid, limit } = limited[0]!;
    expect(limit).toBeGreaterThan(256 * 1024 * 1024);
    const line = readFileSync(`/proc/${pid}/limits`, "utf8")
      .split("\n")
      .find((row) => row.startsWith("Max data size"))!;
    expect(line.split(/\s{2,}/u).slice(1, 3)).toEqual([String(limit), String(limit)]);
    // Once per process: a restarted child is capped again.
    await fetch(`http://127.0.0.1:${port}/exit`);
    await until(() => supervisor!.restarts === 1 && supervisor!.ready, 10_000);
    expect(limited).toHaveLength(2);
    expect(limited[1]!.pid).not.toBe(pid);
  }, 20_000);

  test("the writable-memory probe leaves this process's limit as it was", () => {
    const limit = () =>
      readFileSync("/proc/self/limits", "utf8")
        .split("\n")
        .find((row) => row.startsWith("Max data size"));
    const before = limit();
    const enforced = dataLimitEnforced();
    // Linux (CI runners and the default user namespace) refuses mmap past
    // RLIMIT_DATA; gVisor, which some developer and agent sandboxes run on,
    // doesn't, so only CI pins the answer.
    if (process.env.GITHUB_ACTIONS === "true") expect(enforced).toBe(true);
    else expect(typeof enforced).toBe("boolean");
    expect(limit()).toBe(before);
  });

  test("checks writable memory even when resident memory can't be read at cap time", async () => {
    const port = freePort();
    const events: Array<Record<string, unknown>> = [];
    let data = 1_000;
    supervisor = start(port, {
      dataBudgetBytes: 500,
      dataHeadroomBytes: 100,
      dataLimitEnforced: false,
      limitData: () => 2_000,
      readRssBytes: () => null,
      readDataBytes: () => data,
      guardIntervalMs: 10,
      log: (event) => events.push(event),
    });
    await until(() => supervisor!.ready, 10_000);
    expect(events.find((event) => event.event === "workerd_memory_guard_degraded")).toMatchObject({
      watchesResident: false,
      watchesWritable: true,
    });
    data = 2_001;
    await until(() => supervisor!.restarts === 1, 2_000);
    expect(events.find((event) => event.event === "workerd_memory_exceeded")).toMatchObject({
      dataBytes: 2_001,
      rssBytes: null,
    });
    data = 1_000;
  }, 20_000);

  test("where the kernel doesn't enforce the cap, kills a child at once when it allocates past it", async () => {
    const port = freePort();
    const events: Array<Record<string, unknown>> = [];
    let rss = 100;
    let data = 1_000;
    supervisor = start(port, {
      dataBudgetBytes: 500,
      dataHeadroomBytes: 100,
      dataLimitEnforced: false,
      limitData: () => 2_000,
      readRssBytes: () => rss,
      readDataBytes: () => data,
      // A run in progress and a long drain: the guard doesn't wait for either.
      drainMs: 60_000,
      recycleAtBytes: 1_000_000,
      guardIntervalMs: 10,
      log: (event) => events.push(event),
    });
    expect(events[0]).toEqual({ event: "workerd_data_limit_unenforced", guardIntervalMs: 10 });
    await until(() => supervisor!.ready, 10_000);
    await fetch(`http://127.0.0.1:${port}/busy`);
    // Resident memory past what it had once capped (100) plus the budget (500).
    rss = 601;
    expect(await until(() => supervisor!.restarts === 1, 2_000)).toBeLessThan(500);
    expect(events.find((event) => event.event === "workerd_memory_exceeded")).toMatchObject({
      rssBytes: 601,
      rssLimitBytes: 600,
      dataLimitBytes: 2_000,
    });
    await until(() => supervisor!.ready, 10_000);
    // Writable memory past the cap the kernel didn't hold, before it is touched.
    rss = 100;
    data = 2_001;
    await until(() => supervisor!.restarts === 2, 2_000);
    data = 1_000;
    await until(() => supervisor!.ready, 10_000);
  }, 20_000);

  test("guards a child whose cap couldn't be set, and never one whose cap the kernel holds", async () => {
    const port = freePort();
    let rss = 100;
    supervisor = start(port, {
      dataBudgetBytes: 500,
      dataLimitEnforced: true,
      limitData: () => null,
      readRssBytes: () => rss,
      readDataBytes: () => 0,
      guardIntervalMs: 10,
    });
    await until(() => supervisor!.ready, 10_000);
    rss = 601;
    await until(() => supervisor!.restarts === 1, 2_000);
    await supervisor.stop("SIGKILL");

    rss = 100;
    supervisor = start(freePort(), {
      dataBudgetBytes: 500,
      dataHeadroomBytes: 100,
      dataLimitEnforced: true,
      limitData: () => 2_000,
      readRssBytes: () => rss,
      readDataBytes: () => 0,
      guardIntervalMs: 10,
    });
    await until(() => supervisor!.ready, 10_000);
    // The kernel holds the cap: past the budget, code gets a RangeError instead.
    rss = 10_000;
    await Bun.sleep(300);
    expect(supervisor.restarts).toBe(0);
  }, 20_000);

  test("builds the workerd command for each mode and refuses bad settings", () => {
    const gateway = supervisorOptionsFromEnv({ APP_RUNTIME_MODE: "gateway" });
    expect(gateway.command).toEqual([
      "/usr/local/bin/workerd",
      "serve",
      "--experimental",
      "--directory-path=do-storage=/data",
      "/opt/opengeni-app-runtime/gateway.capnp",
    ]);
    expect(gateway.stallMs).toBe(30_000);
    const withRunner = supervisorOptionsFromEnv({
      APP_RUNTIME_MODE: "gateway",
      APP_SERVER_RUNNER_ADDRESS: "og-runner.ns.svc:8081",
    });
    expect(withRunner.command).toContain("--external-addr=runner=og-runner.ns.svc:8081");
    expect(withRunner.command.at(-1)).toBe("/opt/opengeni-app-runtime/gateway-runner.capnp");
    const runner = supervisorOptionsFromEnv({
      APP_RUNTIME_MODE: "runner",
      GATEWAY_ADDRESS: "og-gw.ns.svc:8080",
    });
    expect(runner.command).toContain("--external-addr=gateway=og-gw.ns.svc:8080");
    expect(runner.env).toEqual({ GATEWAY_HOST: "og-gw.ns.svc:8080" });
    expect(runner.stallMs).toBe(7_000);
    expect(runner.drainMs).toBe(35_000);
    expect(runner.recycleDrainMs).toBe(3_000);
    expect(runner.controlUrl).toBe("http://127.0.0.1:8081/_control");
    expect(runner.recycleAtBytes).toBeUndefined();
    const limitedRunner = supervisorOptionsFromEnv({
      APP_RUNTIME_MODE: "runner",
      GATEWAY_ADDRESS: "og-gw.ns.svc:8080",
      APP_RUNTIME_MEMORY_LIMIT_BYTES: "536870912",
    });
    expect(limitedRunner.recycleAtBytes).toBe(241_591_910);
    expect(limitedRunner.dataBudgetBytes).toBe(295_279_001);
    expect(limitedRunner.dataHeadroomBytes).toBe(80_530_636);
    expect(gateway.drainMs).toBe(0);
    expect(gateway.controlUrl).toBeUndefined();
    expect(() => supervisorOptionsFromEnv({ APP_RUNTIME_MODE: "runner" })).toThrow(
      "GATEWAY_ADDRESS",
    );
    expect(() => supervisorOptionsFromEnv({})).toThrow("APP_RUNTIME_MODE");
    expect(() =>
      supervisorOptionsFromEnv({ APP_RUNTIME_MODE: "gateway", APP_RUNTIME_STALL_MS: "5" }),
    ).toThrow("APP_RUNTIME_STALL_MS");
  });

  test("the runner refuses to start outside a user namespace when one is required", () => {
    const hostMap = "         0          0 4294967295\n";
    const podMap = "         0 3349544960      65536\n";
    expect(inUserNamespace(hostMap)).toBe(false);
    expect(inUserNamespace(podMap)).toBe(true);
    expect(inUserNamespace("0 0 65536\n")).toBe(false);
    expect(inUserNamespace("")).toBe(false);
    const env = {
      APP_RUNTIME_MODE: "runner",
      GATEWAY_ADDRESS: "og-gw.ns.svc:8080",
      APP_RUNTIME_ISOLATION: "userNamespace",
    };
    expect(() => supervisorOptionsFromEnv(env, () => hostMap)).toThrow(USER_NAMESPACE_MISSING);
    expect(supervisorOptionsFromEnv(env, () => podMap).command[0]).toBe("/usr/local/bin/workerd");
    // A sandboxed runtime (gVisor, Kata) or an explicit opt-out is not checked.
    for (const isolation of ["runtimeClass", "none"])
      expect(
        supervisorOptionsFromEnv({ ...env, APP_RUNTIME_ISOLATION: isolation }, () => hostMap)
          .command[0],
      ).toBe("/usr/local/bin/workerd");
  });
});
