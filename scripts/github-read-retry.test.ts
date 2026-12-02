import { expect, test } from "bun:test";
import {
  fetchGitHubRead,
  ghServerError,
  GITHUB_READ_ATTEMPTS,
  transientNetworkError,
} from "./github-read-retry";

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

function failing(errors: unknown[]) {
  let calls = 0;
  const request = (async () => {
    calls += 1;
    const error = errors.shift();
    if (error) throw error;
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  return { request, calls: () => calls };
}

test("a dropped connection or timed-out attempt is retried", async () => {
  const reset = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
  const timeout = new DOMException("The operation timed out.", "TimeoutError");
  const { request, calls } = failing([reset, new TypeError("fetch failed"), timeout]);
  const waits: number[] = [];
  const response = await fetchGitHubRead(
    "https://api.github.com/x",
    {},
    { fetch: request, sleep: async (ms) => void waits.push(ms) },
  );
  expect(response.status).toBe(200);
  expect(calls()).toBe(4);
  expect(waits).toEqual([1_000, 2_000, 4_000]);
});

test("network retries are bounded and the last error is thrown", async () => {
  const errors = Array.from({ length: 6 }, () => new TypeError("fetch failed"));
  const { request, calls } = failing(errors);
  await expect(
    fetchGitHubRead("https://api.github.com/x", {}, { fetch: request, sleep: async () => {} }),
  ).rejects.toThrow("fetch failed");
  expect(calls()).toBe(GITHUB_READ_ATTEMPTS);
});

test("other failures are not retried", async () => {
  const aborted = new DOMException("aborted", "AbortError");
  const programming = new TypeError("Cannot read properties of undefined (reading 'json')");
  for (const error of [aborted, new Error("bad certificate"), programming, "not an error"]) {
    const { request, calls } = failing([error]);
    await expect(
      fetchGitHubRead("https://api.github.com/x", {}, { fetch: request, sleep: async () => {} }),
    ).rejects.toBeDefined();
    expect(calls()).toBe(1);
  }
  expect(transientNetworkError(Object.assign(new Error("x"), { code: "ConnectionRefused" }))).toBe(
    true,
  );
});

test("a TypeError is transient only when fetch failed to connect", () => {
  expect(transientNetworkError(new TypeError("fetch failed"))).toBe(true);
  const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
  expect(transientNetworkError(new TypeError("terminated", { cause: reset }))).toBe(true);
  const undici = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
  expect(transientNetworkError(new TypeError("terminated", { cause: undici }))).toBe(true);
  expect(transientNetworkError(new TypeError("Invalid URL"))).toBe(false);
  expect(transientNetworkError(new TypeError("terminated", { cause: new Error("x") }))).toBe(false);
});
