import { expect, test } from "bun:test";
import { resolve } from "node:path";

const script = resolve(import.meta.dir, "../files/smoke-test.mjs");

/**
 * Runs the `helm test` smoke script against a small fake API whose event
 * pages can end early at their byte limit, as the real API's do.
 */
async function runAgainstFakeApi(options: {
  shortFirstPage: boolean;
  deploymentKey?: string;
  accessKey?: string;
  secretName?: string;
  eventDelayMs?: number;
  timeoutSeconds?: number;
}) {
  let reply = "";
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url);
      const json = (body: unknown, headers: Record<string, string> = {}) =>
        Response.json(body, { headers });
      if (url.pathname === "/readyz") return json({ ok: true, checks: {} });
      if (url.pathname === "/healthz") return json({ ok: true, environment: "test" });
      if (url.pathname === "/v1/config/client") {
        return json({
          auth: options.deploymentKey
            ? { mode: "deploymentKey", headerName: "x-opengeni-access-key" }
            : { mode: "localAdmin" },
        });
      }
      if (
        options.deploymentKey &&
        request.headers.get("x-opengeni-access-key") !== options.deploymentKey
      ) {
        return Response.json({ code: "unauthorized" }, { status: 401 });
      }
      if (url.pathname === "/v1/access/me") return json({ defaultWorkspaceId: "w-1" });
      if (url.pathname === "/v1/workspaces/w-1/sessions" && request.method === "POST") {
        const body = (await request.json()) as { initialMessage: string };
        reply = /smoke-[0-9a-f]+/u.exec(body.initialMessage)?.[0] ?? "";
        return json({ id: "s-1", status: "running" }, {});
      }
      if (url.pathname === "/v1/workspaces/w-1/sessions/s-1/events") {
        if (options.eventDelayMs) await Bun.sleep(options.eventDelayMs);
        const after = Number(url.searchParams.get("after"));
        const events = [
          { sequence: 5, type: "agent.toolCall.output", payload: { output: "x".repeat(64) } },
          { sequence: 9, type: "agent.message.completed", payload: { text: reply } },
          { sequence: 10, type: "turn.completed", payload: {} },
        ].filter((event) => event.sequence > after);
        // The first page stops after one large event, though more follow.
        const page = options.shortFirstPage && after === 0 ? events.slice(0, 1) : events;
        const hasMore = page.length < events.length;
        return json(page, {
          "x-opengeni-has-more": String(hasMore),
          ...(hasMore ? { "x-opengeni-next-after": String(page.at(-1)!.sequence) } : {}),
        });
      }
      if (url.pathname === "/v1/workspaces/w-1/sessions/s-1") {
        return json({ id: "s-1", status: "idle" });
      }
      if (url.pathname.endsWith("/archive")) return json({});
      return new Response("not found", { status: 404 });
    },
  });
  try {
    const child = Bun.spawn([process.execPath, script], {
      env: {
        ...process.env,
        OPENGENI_SMOKE_API_URL: `http://127.0.0.1:${server.port}`,
        OPENGENI_SMOKE_PUBLIC_URL: "",
        OPENGENI_SANDBOX_BACKEND: "none",
        OPENGENI_SMOKE_TIMEOUT_SECONDS: String(options.timeoutSeconds ?? 20),
        OPENGENI_SMOKE_ACCESS_KEY: options.accessKey ?? "",
        OPENGENI_SMOKE_SECRET: options.secretName ?? "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return { stdout, exitCode };
  } finally {
    server.stop(true);
  }
}

test("the smoke check reads past an event page that ends at its byte limit", async () => {
  const { stdout, exitCode } = await runAgainstFakeApi({ shortFirstPage: true });
  expect(stdout).toContain("PASS  model");
  expect(stdout).toContain("SKIP  sandbox");
  expect(exitCode).toBe(0);
}, 60_000);

test("on an access-key deployment the smoke check uses the key from its Secret", async () => {
  const withKey = await runAgainstFakeApi({
    shortFirstPage: false,
    deploymentKey: "k-123",
    accessKey: "k-123",
  });
  expect(withKey.stdout).toContain(
    "PASS  sign-in   auth mode is deploymentKey; the access key works",
  );
  expect(withKey.stdout).toContain("PASS  model");
  expect(withKey.exitCode).toBe(0);

  const withoutKey = await runAgainstFakeApi({ shortFirstPage: false, deploymentKey: "k-123" });
  expect(withoutKey.stdout).toContain("SKIP  sign-in");
  expect(withoutKey.stdout).toContain("key accessKey");
  expect(withoutKey.stdout).toContain("SKIP  model");
  expect(withoutKey.exitCode).toBe(0);
}, 60_000);

test("a configured smoke Secret without its key fails sign-in instead of skipping", async () => {
  const { stdout, exitCode } = await runAgainstFakeApi({
    shortFirstPage: false,
    deploymentKey: "k-123",
    secretName: "opengeni-smoke-test",
  });
  expect(stdout).toContain(
    'FAIL  sign-in   smokeTest.existingSecret is "opengeni-smoke-test", but it has no key accessKey',
  );
  expect(exitCode).toBe(1);
}, 60_000);

test("reading a turn's events stops at the turn's deadline", async () => {
  const { stdout, exitCode } = await runAgainstFakeApi({
    shortFirstPage: false,
    eventDelayMs: 1_500,
    timeoutSeconds: 1,
  });
  expect(stdout).toContain("FAIL  model");
  // The deadline passed during a read: the turn did not finish, the API is not at fault.
  expect(stdout).not.toContain("got no answer");
  expect(exitCode).toBe(1);
}, 60_000);
