import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

const script = resolve(import.meta.dir, "sentry-test-event.ts");
const PUBLIC_KEY = "f00dfacepublickey";

async function runScript(env: Record<string, string>) {
  const child = Bun.spawn(["bun", script], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

async function withCollector<T>(
  status: number,
  run: (dsn: string, events: string[]) => Promise<T>,
) {
  const events: string[] = [];
  const collector = Bun.serve({
    port: 0,
    fetch: async (request) => {
      events.push(await request.text());
      return new Response("{}", { status });
    },
  });
  try {
    return await run(`http://${PUBLIC_KEY}@127.0.0.1:${collector.port}/42`, events);
  } finally {
    collector.stop(true);
  }
}

describe("operator:sentry-test-event", () => {
  test("says error reporting is off when no DSN is configured", async () => {
    const result = await runScript({});
    expect(result.code).toBe(2);
    expect(result.stdout).toContain("Error reporting is off: OPENGENI_SENTRY_DSN is not set.");
  });

  test("sends one scrubbed event and prints that the collector accepted it", async () => {
    await withCollector(200, async (dsn, events) => {
      const result = await runScript({
        OPENGENI_SENTRY_DSN: dsn,
        OPENGENI_ENVIRONMENT: "staging",
        OPENGENI_SERVER_VERSION: "6.57.0",
        OPENGENI_DEPLOYMENT_REVISION: "abc123",
      });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("release opengeni@6.57.0+abc123, environment staging");
      expect(result.stdout).toMatch(/Accepted \(HTTP 200\); event ID [a-f0-9]{32}\./);
      expect(result.stdout + result.stderr).not.toContain(PUBLIC_KEY);
      expect(events).toHaveLength(1);
      expect(events[0]).toContain('"value":"Opengeni error reporting test event"');
      expect(events[0]).toContain('"testEvent":true');
    });
  });

  test("reports a rejection with the collector's status", async () => {
    await withCollector(403, async (dsn) => {
      const result = await runScript({ OPENGENI_SENTRY_DSN: dsn });
      expect(result.code).toBe(1);
      expect(result.stdout).toContain("Not accepted: the collector answered HTTP 403");
    });
  });

  test("reports an unreachable collector", async () => {
    const port = await withCollector(200, async (dsn) => new URL(dsn).port);
    const result = await runScript({
      OPENGENI_SENTRY_DSN: `http://${PUBLIC_KEY}@127.0.0.1:${port}/42`,
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("Not accepted: no HTTP response from the collector");
  });
});
