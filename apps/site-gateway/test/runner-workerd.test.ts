/**
 * The self-hosted runner on the real workerd binary and its real config
 * (`runtime/runner.capnp`), which miniflare can't show: it batches a
 * streamed answer, so it hides whether the runner's headers and heartbeats
 * reach the gateway while code runs. Also checks the config itself loads
 * (its V8 flag and token binding).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AppServerGatewayRunRequest } from "@opengeni/contracts";
import { APP_SERVER_RUNNER_TOKEN_HEADER, RUNNER_CONTROL_KEY_HEADER } from "../src/app-server";

const SITE = "33333333-3333-4333-8333-333333333333";
const VERSION = "55555555-5555-4555-8555-555555555555";
const TOKEN = "runner-token-for-workerd-test";
const CONTROL_KEY = "control-key-for-workerd-test";

let dir = "";
let binary = "";
const processes: Array<ReturnType<typeof Bun.spawn>> = [];
let port = 0;

const freePort = () => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const free = probe.port!;
  probe.stop(true);
  return free;
};

function run(source: string): AppServerGatewayRunRequest {
  return {
    requestId: crypto.randomUUID(),
    versionId: VERSION,
    digest: "0".repeat(64),
    main: "index.js",
    modules: { "index.js": Buffer.from(source).toString("base64") },
    context: {
      runId: crypto.randomUUID(),
      appId: SITE,
      versionId: VERSION,
      trigger: "request",
      viewer: { id: "user:user-1", email: "a@example.com", name: "A", kind: "member" },
      token: "run-token",
      hostCallLimit: 3,
      logLimit: 200,
    },
    request: { method: "GET", path: "/", headers: [], bodyBase64: "" },
    limits: { timeoutMs: 10_000, cpuMs: 1000, responseBytes: 4096 },
  };
}

const post = (body: unknown, token: string | null = TOKEN, at = port) =>
  fetch(`http://127.0.0.1:${at}/run`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token === null ? {} : { [APP_SERVER_RUNNER_TOKEN_HEADER]: token }),
    },
    body: JSON.stringify(body),
  });

/** Starts the runner on workerd and returns its port once it answers. */
async function startRunner(env: Record<string, string>): Promise<number> {
  const at = freePort();
  processes.push(
    Bun.spawn(
      [
        binary,
        "serve",
        "--experimental",
        `--socket-addr=http=127.0.0.1:${at}`,
        `--external-addr=gateway=127.0.0.1:${freePort()}`,
        join(dir, "runner.capnp"),
      ],
      {
        env: { ...process.env, APP_RUNNER_TOKEN: TOKEN, GATEWAY_HOST: "gw.ns.svc:8080", ...env },
        stdout: "inherit",
        stderr: "inherit",
      },
    ),
  );
  for (let attempt = 0; ; attempt += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${at}/healthz`)).ok) return at;
    } catch {
      if (attempt > 100) throw new Error("workerd did not start");
      await Bun.sleep(100);
    }
  }
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "runner-workerd-"));
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "../src/runner.ts")],
    outdir: dir,
    target: "browser",
    format: "esm",
    naming: "[name].js",
  });
  if (!build.success) throw new AggregateError(build.logs, "runner build failed");
  copyFileSync(resolve(import.meta.dir, "../runtime/runner.capnp"), join(dir, "runner.capnp"));
  binary = (await import(import.meta.resolve("workerd", import.meta.resolve("miniflare"))))
    .default as string;
  port = await startRunner({});
}, 30_000);

afterAll(async () => {
  for (const child of processes) {
    child.kill("SIGKILL");
    await child.exited;
  }
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("the runner on workerd", () => {
  test("refuses runs without the gateway's token", async () => {
    // Several on one kept-alive connection: a refusal must leave it usable.
    for (const token of [null, "", "wrong", `${TOKEN}x`]) {
      const response = await post({ siteId: SITE, run: run("export default {}") }, token);
      expect(response.status).toBe(401);
      await response.arrayBuffer();
    }
  });

  test("with a control key, takes runs only once armed and none once draining", async () => {
    const at = await startRunner({ APP_RUNNER_CONTROL_KEY: CONTROL_KEY });
    const hello = run("export default { fetch: () => new Response('hi') };");
    const control = (action: string, key: string) =>
      fetch(`http://127.0.0.1:${at}/_control/${action}`, {
        method: "POST",
        headers: { [RUNNER_CONTROL_KEY_HEADER]: key },
      });
    const before = await post({ siteId: SITE, run: hello }, TOKEN, at);
    expect(before.status).toBe(503);
    expect(await before.json()).toEqual({ error: { code: "unavailable" } });
    // The token still comes first: no hint to a caller without it.
    expect((await post({ siteId: SITE, run: hello }, "wrong", at)).status).toBe(401);
    expect((await control("arm", "wrong")).status).toBe(401);
    expect((await control("arm", CONTROL_KEY)).status).toBe(200);
    const armed = await post({ siteId: SITE, run: hello }, TOKEN, at);
    expect(armed.status).toBe(200);
    const result = JSON.parse(await armed.text()) as { bodyBase64: string; error: unknown };
    expect(result.error).toBeNull();
    expect(Buffer.from(result.bodyBase64, "base64").toString()).toBe("hi");
    expect((await control("drain", CONTROL_KEY)).status).toBe(200);
    const drained = await post({ siteId: SITE, run: hello }, TOKEN, at);
    expect(drained.status).toBe(503);
    expect(await drained.json()).toEqual({ error: { code: "unavailable" } });
    // Without a control key (the runner above) there is no control path at all.
    const noControl = await fetch(`http://127.0.0.1:${port}/_control/drain`, { method: "POST" });
    expect(noControl.status).toBe(404);
  }, 30_000);

  /**
   * Runs the gateway's own runOnRunner in workerd against a runner at
   * `runnerPort`, since workerd reports both a refused connection and a
   * dropped answer to JavaScript only as "Network connection lost.".
   * Returns the caller's port.
   */
  async function startCaller(runnerPort: number): Promise<number> {
    writeFileSync(
      join(dir, "caller.ts"),
      `import { runOnRunner } from ${JSON.stringify(resolve(import.meta.dir, "../src/app-server.ts"))};
export default {
  async fetch(request, env) {
    const { siteId, run } = await request.json();
    return Response.json(await runOnRunner(env.RUNNER, siteId, run, { token: "t" }));
  },
};`,
    );
    const build = await Bun.build({
      entrypoints: [join(dir, "caller.ts")],
      outdir: dir,
      target: "browser",
      format: "esm",
      naming: "[name].js",
    });
    if (!build.success) throw new AggregateError(build.logs, "caller build failed");
    writeFileSync(
      join(dir, "caller.capnp"),
      `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = .caller),
    (name = "runner", external = (address = "127.0.0.1:${runnerPort}", http = ())),
  ],
  sockets = [ (name = "http", address = "127.0.0.1:0", http = (), service = "main") ],
);
const caller :Workerd.Worker = (
  modules = [ (name = "caller.js", esModule = embed "caller.js") ],
  compatibilityDate = "2026-07-01",
  bindings = [ (name = "RUNNER", service = "runner") ],
);
`,
    );
    const callerPort = freePort();
    processes.push(
      Bun.spawn(
        [binary, "serve", `--socket-addr=http=127.0.0.1:${callerPort}`, join(dir, "caller.capnp")],
        { stdout: "inherit", stderr: "ignore" },
      ),
    );
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fetch(`http://127.0.0.1:${callerPort}/`);
        break;
      } catch {
        if (attempt > 100) throw new Error("workerd did not start");
        await Bun.sleep(100);
      }
    }
    return callerPort;
  }

  test("the gateway's runner calls ride through a runner that isn't listening yet", async () => {
    const runnerPort = freePort();
    const callerPort = await startCaller(runnerPort);
    // The runner comes up a second after the run is sent.
    let late: ReturnType<typeof Bun.serve> | undefined;
    const opening = Bun.sleep(1_000).then(() => {
      late = Bun.serve({
        port: runnerPort,
        hostname: "127.0.0.1",
        fetch: () =>
          Response.json({
            status: 200,
            headers: [],
            bodyBase64: Buffer.from("late").toString("base64"),
            logs: "",
            error: null,
          }),
      });
    });
    try {
      const started = performance.now();
      const response = await fetch(`http://127.0.0.1:${callerPort}/`, {
        method: "POST",
        body: JSON.stringify({ siteId: SITE, run: run("export default {}") }),
      });
      const result = (await response.json()) as { bodyBase64: string; error: unknown };
      expect(result.error).toBeNull();
      expect(Buffer.from(result.bodyBase64, "base64").toString()).toBe("late");
      expect(performance.now() - started).toBeGreaterThanOrEqual(900);
    } finally {
      await opening;
      late?.stop(true);
    }
  }, 30_000);

  test("the gateway never sends a run again whose answer was lost after it ran", async () => {
    // A runner that takes the run (as if its code wrote data) and then drops
    // the connection without answering, at once.
    let runs = 0;
    const runnerPort = freePort();
    const dropping = Bun.listen<{ buffered: string }>({
      hostname: "127.0.0.1",
      port: runnerPort,
      socket: {
        open(socket) {
          socket.data = { buffered: "" };
        },
        data(socket, chunk) {
          socket.data.buffered += new TextDecoder().decode(chunk);
          if (socket.data.buffered.startsWith("POST ")) {
            runs += 1;
            socket.data.buffered = "";
            socket.end();
            return;
          }
          if (socket.data.buffered.includes("\r\n\r\n")) {
            socket.data.buffered = "";
            socket.write(
              'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 11\r\n\r\n{"ok":true}',
            );
          }
        },
      },
    });
    try {
      const callerPort = await startCaller(runnerPort);
      const response = await fetch(`http://127.0.0.1:${callerPort}/`, {
        method: "POST",
        body: JSON.stringify({ siteId: SITE, run: run("export default {}") }),
      });
      const result = (await response.json()) as { status: number; error: string | null };
      expect(result.error).toContain("unavailable");
      expect(runs).toBe(1);
    } finally {
      dropping.stop(true);
    }
  }, 30_000);

  test("answers at once and beats each second while code runs", async () => {
    const started = performance.now();
    const response = await post({
      siteId: SITE,
      run: run(
        "export default { async fetch() { await new Promise((r) => setTimeout(r, 2600)); return new Response('slow'); } };",
      ),
    });
    const headersAfter = performance.now() - started;
    expect(response.status).toBe(200);
    expect(headersAfter).toBeLessThan(500);
    const reader = response.body!.getReader();
    const arrivals: number[] = [];
    let text = "";
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      arrivals.push(performance.now());
      text += new TextDecoder().decode(next.value);
    }
    const gaps = arrivals.map((at, index) => at - (index ? arrivals[index - 1]! : started));
    expect(Math.max(...gaps)).toBeLessThan(1_500);
    expect(text.match(/^ +/u)?.[0].length).toBeGreaterThanOrEqual(2);
    const result = JSON.parse(text) as { status: number; bodyBase64: string; error: unknown };
    expect(result.error).toBeNull();
    expect(Buffer.from(result.bodyBase64, "base64").toString()).toBe("slow");
  });

  test("sends its headers before code that never yields has run", async () => {
    // The gateway retries a call that failed before headers: safe only
    // because the headers leave before the code runs.
    const at = await startRunner({});
    const started = performance.now();
    const response = await post(
      {
        siteId: SITE,
        run: run(
          "const until = Date.now() + 1500; while (Date.now() < until) {} export default { fetch() { const end = Date.now() + 1500; while (Date.now() < end) {} return new Response('done'); } };",
        ),
      },
      TOKEN,
      at,
    );
    expect(response.status).toBe(200);
    expect(performance.now() - started).toBeLessThan(500);
    expect(JSON.parse(await response.text())).toMatchObject({ error: null });
  }, 30_000);

  test("reports runs in progress", async () => {
    const pending = post({
      siteId: SITE,
      run: run(
        "export default { async fetch() { await new Promise((r) => setTimeout(r, 800)); return new Response('x'); } };",
      ),
    });
    await Bun.sleep(300);
    expect(await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()).toEqual({
      ok: true,
      active: 1,
    });
    await (await pending).text();
    expect(await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()).toEqual({
      ok: true,
      active: 0,
    });
  });
});
