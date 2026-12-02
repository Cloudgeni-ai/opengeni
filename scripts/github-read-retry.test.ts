import { expect, test } from "bun:test";
import { fetchGitHubRead, ghServerError, GITHUB_READ_ATTEMPTS } from "./github-read-retry";

function scripted(statuses: number[]) {
  const seen: Array<{ url: string; method: string | undefined; signal: boolean }> = [];
  const request = (async (url: string, init?: RequestInit) => {
    seen.push({ url, method: init?.method, signal: Boolean(init?.signal) });
    const status = statuses.shift() ?? 200;
    return new Response(JSON.stringify({ status }), { status });
  }) as typeof fetch;
  return { request, seen };
}

test("a 5xx read is retried with growing waits until GitHub answers", async () => {
  const { request, seen } = scripted([502, 503, 200]);
  const waits: number[] = [];
  const response = await fetchGitHubRead(
    "https://api.github.com/repos/o/r/actions/runs/1/attempts/2/jobs",
    { headers: { accept: "application/vnd.github+json" } },
    { fetch: request, sleep: async (ms) => void waits.push(ms), timeoutMs: 30_000 },
  );
  expect(response.status).toBe(200);
  expect(seen).toHaveLength(3);
  expect(seen.every((call) => call.method === "GET" && call.signal)).toBe(true);
  expect(waits).toEqual([1_000, 2_000]);
});

test("retries are bounded and the last 5xx is returned", async () => {
  const { request, seen } = scripted([502, 502, 502, 502, 502]);
  const waits: number[] = [];
  const response = await fetchGitHubRead(
    "https://api.github.com/x",
    {},
    {
      fetch: request,
      sleep: async (ms) => void waits.push(ms),
    },
  );
  expect(response.status).toBe(502);
  expect(seen).toHaveLength(GITHUB_READ_ATTEMPTS);
  expect(waits).toEqual([1_000, 2_000, 4_000]);
});

test("a 4xx or success is returned at once", async () => {
  for (const status of [200, 404, 403, 422]) {
    const { request, seen } = scripted([status]);
    const response = await fetchGitHubRead(
      "https://api.github.com/x",
      {},
      {
        fetch: request,
        sleep: async () => {
          throw new Error("must not wait");
        },
      },
    );
    expect(response.status).toBe(status);
    expect(seen).toHaveLength(1);
  }
});

test("gh reports a server error by its HTTP status", () => {
  expect(ghServerError("gh: Server Error (HTTP 502)")).toBe(true);
  expect(ghServerError("HTTP 503: Service Unavailable")).toBe(true);
  expect(ghServerError("gh: Not Found (HTTP 404)")).toBe(false);
  expect(ghServerError("")).toBe(false);
});
