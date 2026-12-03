import { afterAll, expect, test } from "bun:test";
import { download } from "./queue-demand-tooling";

// The promtool and Helm downloads behind the alert tests retry only
// transient failures, a bounded number of times.

let statuses: number[] = [];
let requests = 0;
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch() {
    requests += 1;
    const status = statuses.shift() ?? 200;
    return new Response(status === 200 ? "sha256sums" : "unavailable", { status });
  },
});
afterAll(() => server.stop(true));

const url = `http://127.0.0.1:${server.port}/sha256sums.txt`;
const delays: number[] = [];
const sleep = async (ms: number) => {
  delays.push(ms);
};

function reset(next: number[]) {
  statuses = next;
  requests = 0;
  delays.length = 0;
}

/** GitHub's CDN has answered 618, which a Response cannot be constructed with. */
function answering(sequence: Array<number | Error>) {
  const calls: string[] = [];
  const fetchStub = async (target: string, init: RequestInit) => {
    calls.push(target);
    const next = sequence.shift();
    if (next instanceof Error) throw next;
    if (next !== undefined) return { ok: false, status: next, body: null } as unknown as Response;
    return await fetch(target, init);
  };
  return { calls, fetch: fetchStub };
}

test("a transient status is retried with backoff until the file arrives", async () => {
  reset([503, 502]);
  const body = await download(url, { sleep });
  expect(new TextDecoder().decode(body)).toBe("sha256sums");
  expect(requests).toBe(3);
  expect(delays).toEqual([1_000, 2_000]);
});

test("a nonstandard CDN status and a dropped connection are retried", async () => {
  reset([]);
  const stub = answering([618, new TypeError("fetch failed: connection reset")]);
  const body = await download(url, { fetch: stub.fetch, sleep });
  expect(new TextDecoder().decode(body)).toBe("sha256sums");
  expect(stub.calls).toHaveLength(3);
  expect(delays).toEqual([1_000, 2_000]);
});

test("a persistent transient failure fails after four attempts", async () => {
  reset([]);
  const stub = answering([618, 618, 618, 618, 618]);
  await expect(download(url, { fetch: stub.fetch, sleep })).rejects.toThrow(
    `Cannot download test tool: 618 ${url}`,
  );
  expect(stub.calls).toHaveLength(4);
  expect(delays).toEqual([1_000, 2_000, 4_000]);
});

test("a missing file fails at once", async () => {
  reset([404]);
  await expect(download(url, { sleep })).rejects.toThrow(`Cannot download test tool: 404 ${url}`);
  expect(requests).toBe(1);
  expect(delays).toEqual([]);
});

test("a stalled download is not retried past the shared budget", async () => {
  reset([]);
  const timeout = new DOMException("The operation timed out.", "TimeoutError");
  const stub = answering([timeout, timeout]);
  // The first attempt used up all but half a second of the 120 s budget.
  const clock = [0, 0, 119_500];
  const now = () => clock.shift() ?? 119_500;
  await expect(download(url, { fetch: stub.fetch, sleep, now })).rejects.toThrow(
    `Cannot download test tool: The operation timed out. ${url}`,
  );
  expect(stub.calls).toHaveLength(1);
  expect(delays).toEqual([]);
});
