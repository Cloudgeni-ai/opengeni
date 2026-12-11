import { afterEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const scriptUrl = new URL("./dev-stack.sh", import.meta.url);
const readinessPath = new URL("./dev-stack-readiness.sh", import.meta.url).pathname;

const PORT_VARIABLES = [
  "OPENGENI_API_PORT",
  "OPENGENI_WORKER_HTTP_PORT",
  "OPENGENI_TURN_WORKER_HTTP_PORT",
  "OPENGENI_ARTIFACT_MATERIALIZER_HTTP_PORT",
  "OPENGENI_ARTIFACT_OUTBOX_HTTP_PORT",
  "OPENGENI_WEB_PORT",
] as const;
type PortVariable = (typeof PORT_VARIABLES)[number];

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

/** A port nothing listens on: bound once, then released. */
function closedPort(): number {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = server.port as number;
  server.stop(true);
  return port;
}

function serve(status: () => number): number {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("", { status: status() }),
  });
  servers.push(server);
  return server.port as number;
}

/** Accepts connections but never answers. */
function stalled(): number {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Promise<Response>(() => {}),
  });
  servers.push(server);
  return server.port as number;
}

async function waitForReadiness(
  ports: Record<PortVariable, number>,
  env: Record<string, string> = {},
  processesRunning: boolean | string = true,
) {
  const liveness =
    typeof processesRunning === "string"
      ? processesRunning
      : processesRunning
        ? "return 0"
        : "return 1";
  const child = Bun.spawn(
    [
      "bash",
      "-c",
      `set -euo pipefail
failed_process_status=0
dev_processes_running() { ${liveness}; }
. "$READINESS"
if wait_for_stack_readiness; then echo "result=ready"; else echo "result=failed status=$failed_process_status"; fi`,
    ],
    {
      env: {
        PATH: process.env.PATH ?? "",
        READINESS: readinessPath,
        ...Object.fromEntries(PORT_VARIABLES.map((name) => [name, String(ports[name])])),
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

describe("development stack supervision", () => {
  test("requires aggregate readiness and stops on schema or child-process failure", async () => {
    const source = await readFile(scriptUrl, "utf8");
    const readiness = await readFile(readinessPath, "utf8");
    expect(source).toContain(". ./scripts/dev-stack-readiness.sh");
    expect(source).toContain("if ! wait_for_stack_readiness; then");
    expect(source).toContain("if ! monitor_dev_stack; then");
    expect(source).toContain("dev_processes_running");
    expect(source).toContain("signal_process_tree");
    expect(source).toContain("signal_process_tree KILL");
    expect(readiness).toContain('if [ "$unhealthy_checks" -ge 24 ]');
    expect(readiness).toContain("STACK_PROBE_TIMEOUT=5 stack_http_ready");
    expect(readiness).toContain("sleep 5");
    expect(source).toContain('bun scripts/watch-development-schema.ts "$(pwd)"');
    for (const path of [
      "${OPENGENI_API_PORT}/healthz",
      "${OPENGENI_WORKER_HTTP_PORT}/healthz",
      "${OPENGENI_TURN_WORKER_HTTP_PORT}/healthz",
      "${OPENGENI_ARTIFACT_MATERIALIZER_HTTP_PORT}/healthz",
      "${OPENGENI_ARTIFACT_OUTBOX_HTTP_PORT}/healthz",
      "${OPENGENI_WEB_PORT}/",
    ]) {
      expect(readiness).toContain(path);
    }
    expect(source).not.toMatch(/^wait$/mu);
  });

  test("a timeout names each unready endpoint, why, and where its output is", async () => {
    const ok = () => 200;
    const ports = {
      OPENGENI_API_PORT: serve(ok),
      OPENGENI_WORKER_HTTP_PORT: serve(() => 503),
      OPENGENI_TURN_WORKER_HTTP_PORT: closedPort(),
      OPENGENI_ARTIFACT_MATERIALIZER_HTTP_PORT: serve(ok),
      OPENGENI_ARTIFACT_OUTBOX_HTTP_PORT: serve(ok),
      OPENGENI_WEB_PORT: serve(ok),
    };
    const result = await waitForReadiness(ports, { OPENGENI_DEV_READINESS_TIMEOUT_SECONDS: "1" });
    expect(result.stdout).toContain("result=failed status=1");
    expect(result.stderr).toContain(
      "Opengeni dev stack did not become ready within 1 seconds. Not ready:",
    );
    expect(result.stderr).toContain(
      `  - control worker: http://127.0.0.1:${ports.OPENGENI_WORKER_HTTP_PORT}/healthz (answered HTTP 503)`,
    );
    expect(result.stderr).toContain(
      `  - turn worker: http://127.0.0.1:${ports.OPENGENI_TURN_WORKER_HTTP_PORT}/healthz (not accepting connections yet)`,
    );
    expect(result.stderr).toContain("Each service logs to this terminal");
    expect(result.stderr).toContain("OPENGENI_DEV_READINESS_TIMEOUT_SECONDS");
    for (const ready of ["API:", "artifact materializer:", "artifact outbox:", "web:"])
      expect(result.stderr).not.toContain(`  - ${ready}`);
  });

  test("a slow start keeps waiting, reports what is pending, and succeeds", async () => {
    const startedAt = Date.now();
    const slow = () => (Date.now() - startedAt < 2_500 ? 503 : 200);
    const ok = () => 200;
    const ports = {
      OPENGENI_API_PORT: serve(ok),
      OPENGENI_WORKER_HTTP_PORT: serve(slow),
      OPENGENI_TURN_WORKER_HTTP_PORT: serve(ok),
      OPENGENI_ARTIFACT_MATERIALIZER_HTTP_PORT: serve(ok),
      OPENGENI_ARTIFACT_OUTBOX_HTTP_PORT: serve(ok),
      OPENGENI_WEB_PORT: serve(slow),
    };
    const result = await waitForReadiness(ports, { STACK_READINESS_REPORT_SECONDS: "1" });
    expect(result.stdout).toContain("result=ready");
    expect(result.stdout).toContain("Opengeni dev stack ready:");
    expect(result.stdout).toMatch(
      /Opengeni setup: still starting after \d+s; waiting for control worker, web\./,
    );
    expect(result.stderr).toBe("");
  });

  test("an exited service stops the wait at once", async () => {
    const ports = Object.fromEntries(PORT_VARIABLES.map((name) => [name, closedPort()])) as Record<
      PortVariable,
      number
    >;
    const startedAt = Date.now();
    const result = await waitForReadiness(ports, {}, false);
    expect(result.stdout).toContain("result=failed");
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  test("a stalled endpoint cannot hold the wait past its deadline", async () => {
    const ok = () => 200;
    const ports = {
      OPENGENI_API_PORT: serve(ok),
      OPENGENI_WORKER_HTTP_PORT: serve(ok),
      OPENGENI_TURN_WORKER_HTTP_PORT: serve(ok),
      OPENGENI_ARTIFACT_MATERIALIZER_HTTP_PORT: serve(ok),
      OPENGENI_ARTIFACT_OUTBOX_HTTP_PORT: serve(ok),
      OPENGENI_WEB_PORT: stalled(),
    };
    const startedAt = Date.now();
    const result = await waitForReadiness(ports, { OPENGENI_DEV_READINESS_TIMEOUT_SECONDS: "1" });
    // Probes are capped to the time left, not their 5 s startup timeout.
    expect(Date.now() - startedAt).toBeLessThan(4_000);
    expect(result.stdout).toContain("result=failed status=1");
    expect(result.stderr).toMatch(
      new RegExp(
        `  - web: http://127\\.0\\.0\\.1:${ports.OPENGENI_WEB_PORT}/ \\(no answer within \\ds\\)`,
      ),
    );
  });

  test("a service that exits during a stalled probe round stops the wait before the round ends", async () => {
    const ports = Object.fromEntries(PORT_VARIABLES.map((name) => [name, stalled()])) as Record<
      PortVariable,
      number
    >;
    const startedAt = Date.now();
    // Alive for the first check only: the exit happens while the first probe stalls.
    const result = await waitForReadiness(
      ports,
      {},
      'liveness_checks=$((${liveness_checks:-0} + 1)); [ "$liveness_checks" -le 1 ]',
    );
    expect(result.stdout).toContain("result=failed");
    // One probe (5 s), not a whole round of six.
    expect(Date.now() - startedAt).toBeLessThan(9_000);
  }, 20_000);

  test("the deadline defaults to ten minutes and ignores an invalid override", async () => {
    const readTimeout = async (value?: string) => {
      const child = Bun.spawn(["bash", "-c", '. "$READINESS"; stack_readiness_timeout_seconds'], {
        env: {
          PATH: process.env.PATH ?? "",
          READINESS: readinessPath,
          ...(value === undefined ? {} : { OPENGENI_DEV_READINESS_TIMEOUT_SECONDS: value }),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      return {
        stdout: (await new Response(child.stdout).text()).trim(),
        stderr: await new Response(child.stderr).text(),
      };
    };
    expect((await readTimeout()).stdout).toBe("600");
    expect((await readTimeout("1200")).stdout).toBe("1200");
    const invalid = await readTimeout("ten");
    expect(invalid.stdout).toBe("600");
    expect(invalid.stderr).toContain("Ignoring OPENGENI_DEV_READINESS_TIMEOUT_SECONDS=ten");
  });
});
