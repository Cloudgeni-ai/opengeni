import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  inUserNamespace,
  startSupervisor,
  supervisorOptionsFromEnv,
  USER_NAMESPACE_MISSING,
  type Supervisor,
} from "../runtime/supervisor";

/** A stand-in for workerd: one thread, `/hang` never yields, `/exit` exits. */
const CHILD = `
const server = Bun.serve({
  port: Number(process.env.CHILD_PORT),
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/hang") { while (true) {} }
    if (path === "/exit") setTimeout(() => process.exit(3), 10);
    return new Response("ok");
  },
});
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

function start(port: number): Supervisor {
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
