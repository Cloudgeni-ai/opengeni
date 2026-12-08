import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  download,
  installTestTool,
  PINNED_TEST_TOOLS,
  testTool,
  testToolVariables,
} from "./queue-demand-tooling";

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

test("on a CI runner a test never downloads a tool the workflow did not install", async () => {
  // A live release download at test time failed a whole main CI run with a 403.
  const runner = { GITHUB_ACTIONS: "true", PATH: "" };
  await expect(testTool("promtool", "3.5.0", runner)).rejects.toThrow(
    "OPENGENI_PROMTOOL_3_5_0 is not set: CI installs the pinned test tools",
  );
  await expect(testTool("promtool", "2.55.1", runner)).rejects.toThrow(
    "OPENGENI_PROMTOOL_2_55_1 is not set",
  );
  await expect(testTool("promtool", undefined, runner)).rejects.toThrow(
    "OPENGENI_PROMTOOL is not set",
  );
  // The installed tools are used as they are.
  expect(
    await testTool("promtool", "3.5.0", { ...runner, OPENGENI_PROMTOOL_3_5_0: "/tools/promtool" }),
  ).toBe("/tools/promtool");
  expect(await testTool("promtool", undefined, { ...runner, OPENGENI_PROMTOOL: "/p" })).toBe("/p");
});

test("every pinned tool names its official archive, digest, binary and variable", () => {
  for (const [id, tool] of Object.entries(PINNED_TEST_TOOLS)) {
    expect(tool.url, id).toStartWith("https://");
    expect(tool.sha256, id).toMatch(/^[0-9a-f]{64}$/);
    expect(tool.url, id).toContain(id.split("-")[1]!);
    expect(tool.env, id).toMatch(/^OPENGENI_[A-Z0-9_]+$/);
  }
  // A promtool asked for without a version is the default engine.
  expect(testToolVariables("promtool-3.5.0")).toEqual([
    "OPENGENI_PROMTOOL_3_5_0",
    "OPENGENI_PROMTOOL",
  ]);
  expect(testToolVariables("promtool-2.55.1")).toEqual(["OPENGENI_PROMTOOL_2_55_1"]);
  expect(testToolVariables("helm-3.19.0")).toEqual(["OPENGENI_HELM"]);
});

test("an archive must match the pinned digest, and a verified install is reused", async () => {
  const root = await mkdtemp(join(tmpdir(), "opengeni-test-tools-"));
  try {
    const fetched: string[] = [];
    await expect(
      installTestTool("promtool-3.5.0", root, async (archiveUrl) => {
        fetched.push(archiveUrl);
        return new TextEncoder().encode("not the release");
      }),
    ).rejects.toThrow(`but test-tools.json pins ${PINNED_TEST_TOOLS["promtool-3.5.0"].sha256}`);
    expect(fetched).toEqual([PINNED_TEST_TOOLS["promtool-3.5.0"].url]);

    // A restored cache: the binary and the hash recorded when it was installed.
    const dir = join(root, "opengeni-promtool-2.55.1-linux-amd64");
    const binary = join(dir, PINNED_TEST_TOOLS["promtool-2.55.1"].binary);
    await mkdir(join(binary, ".."), { recursive: true });
    await writeFile(binary, "promtool bytes");
    await writeFile(
      join(dir, "verified.sha256"),
      createHash("sha256").update("promtool bytes").digest("hex"),
    );
    const offline = async (): Promise<Uint8Array> => {
      throw new Error("a verified install must not be downloaded again");
    };
    expect(await installTestTool("promtool-2.55.1", root, offline)).toBe(binary);
    await writeFile(binary, "changed bytes");
    await expect(installTestTool("promtool-2.55.1", root, offline)).rejects.toThrow(
      "Cached promtool-2.55.1 checksum mismatch",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
