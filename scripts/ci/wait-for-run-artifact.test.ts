import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ABSENT_POLLS_WITHOUT_PRODUCER,
  ARCHIVE_READ_TIMEOUT_MS,
  DEADLINE_MS,
  GitHubReadError,
  githubRunReads,
  receiveInto,
  REFUSED_READS,
  SETTLED_POLLS_WITHOUT_ARTIFACT,
  UNAVAILABLE_DOWNLOADS,
  verdict,
  waitForArtifact,
  type ListedArtifact,
  type Receipt,
  type RunJob,
  type RunReads,
} from "./wait-for-run-artifact";

const producer = "Build exact artifact runtime inputs";
const listed: ListedArtifact = { id: 7, sizeInBytes: 3, digest: "sha256:abc" };
const received = async (): Promise<Receipt> => ({ kind: "received" });
const unused = async (): Promise<boolean> => {
  throw new Error("not downloaded in this test");
};
const job = (name: string, status: string, conclusion: string | null = null): RunJob => ({
  name: `${producer} / ${name}`,
  status,
  conclusion,
});

describe("verdict", () => {
  test("a listed artifact is ready whatever the jobs say", () => {
    expect(verdict(true, [job("Assemble", "completed", "failure")], producer, 0)).toEqual({
      kind: "ready",
    });
  });

  test("waits while producer jobs run and ignores other jobs", () => {
    const jobs = [
      job("Native smoke receipt (darwin-x64)", "in_progress"),
      job("Assemble", "queued"),
      { name: "Unit tests (1/12)", status: "completed", conclusion: "failure" },
    ];
    expect(verdict(false, jobs, producer, 0)).toEqual({ kind: "wait", pending: 2 });
  });

  test("fails at once when a producer job fails or is cancelled", () => {
    for (const conclusion of ["failure", "cancelled", "timed_out"]) {
      const result = verdict(
        false,
        [
          job("Native smoke receipt (win32-x64-msvc)", "completed", conclusion),
          job("Assemble", "queued"),
        ],
        producer,
        0,
      );
      expect(result).toEqual({
        kind: "failed",
        reason: `${producer} / Native smoke receipt (win32-x64-msvc) concluded ${conclusion}`,
      });
    }
  });

  test("gives a settled producer a grace period for the artifact listing", () => {
    const jobs = [job("Assemble", "completed", "success")];
    expect(verdict(false, jobs, producer, SETTLED_POLLS_WITHOUT_ARTIFACT - 1)).toEqual({
      kind: "wait",
      pending: 0,
    });
    expect(verdict(false, jobs, producer, SETTLED_POLLS_WITHOUT_ARTIFACT)).toEqual({
      kind: "failed",
      reason: `${producer} finished without uploading the artifact`,
    });
    expect(
      verdict(
        false,
        [job("Assemble", "completed", "skipped")],
        producer,
        SETTLED_POLLS_WITHOUT_ARTIFACT,
      ),
    ).toEqual({ kind: "failed", reason: `${producer} / Assemble was skipped` });
  });

  test("keeps waiting before the producer's jobs exist", () => {
    expect(verdict(false, [], producer, 100)).toEqual({ kind: "wait", pending: 0 });
    expect(verdict(false, [], producer, 0, ABSENT_POLLS_WITHOUT_PRODUCER - 1)).toEqual({
      kind: "wait",
      pending: 0,
    });
  });

  test("fails when the producer never shows a job", () => {
    expect(verdict(false, [], producer, 0, ABSENT_POLLS_WITHOUT_PRODUCER)).toEqual({
      kind: "failed",
      reason: `${producer} started no jobs in this run`,
    });
  });

  test("fails when the producer's caller job ends without starting its jobs", () => {
    const caller = (status: string, conclusion: string | null) => [
      { name: producer, status, conclusion },
    ];
    expect(verdict(false, caller("completed", "failure"), producer, 0)).toEqual({
      kind: "failed",
      reason: `${producer} concluded failure`,
    });
    expect(verdict(false, caller("completed", "skipped"), producer, 0)).toEqual({
      kind: "failed",
      reason: `${producer} was skipped`,
    });
    expect(verdict(false, caller("in_progress", null), producer, 0)).toEqual({
      kind: "wait",
      pending: 0,
    });
    // A caller listed without its called jobs counts as a producer with no jobs.
    for (const [status, conclusion] of [
      ["in_progress", null],
      ["completed", "success"],
    ] as const)
      expect(
        verdict(false, caller(status, conclusion), producer, 0, ABSENT_POLLS_WITHOUT_PRODUCER),
      ).toEqual({ kind: "failed", reason: `${producer} started no jobs in this run` });
  });
});

describe("waitForArtifact", () => {
  function scripted(states: { listed: boolean; jobs: RunJob[] }[]): RunReads & { polls: number } {
    const reads = {
      polls: 0,
      async listedArtifact() {
        const state = states[Math.min(reads.polls, states.length - 1)]!;
        if (state.listed) reads.polls++;
        return state.listed ? listed : undefined;
      },
      async latestJobs() {
        return states[Math.min(reads.polls++, states.length - 1)]!.jobs;
      },
      async downloadArtifact(): Promise<boolean> {
        throw new Error("scripted reads download through receive");
      },
    };
    return reads;
  }

  test("returns once the artifact appears", async () => {
    const reads = scripted([
      { listed: false, jobs: [job("Assemble", "in_progress")] },
      { listed: false, jobs: [job("Assemble", "in_progress")] },
      { listed: true, jobs: [] },
    ]);
    const slept: number[] = [];
    const result = await waitForArtifact(reads, "artifact", producer, received, {
      sleep: async (ms) => void slept.push(ms),
      log: () => {},
    });
    expect(result).toEqual({ kind: "ready" });
    expect(slept).toEqual([10_000, 10_000]);
  });

  test("fails when the producer fails", async () => {
    const reads = scripted([
      { listed: false, jobs: [job("Assemble", "in_progress")] },
      { listed: false, jobs: [job("Assemble", "completed", "failure")] },
    ]);
    const result = await waitForArtifact(reads, "artifact", producer, received, {
      sleep: async () => {},
      log: () => {},
    });
    expect(result.kind).toBe("failed");
  });

  test("fails after a settled producer never lists the artifact", async () => {
    const reads = scripted([{ listed: false, jobs: [job("Assemble", "completed", "success")] }]);
    const result = await waitForArtifact(reads, "artifact", producer, received, {
      sleep: async () => {},
      log: () => {},
    });
    expect(result).toEqual({
      kind: "failed",
      reason: `${producer} finished without uploading the artifact`,
    });
    expect(reads.polls).toBe(SETTLED_POLLS_WITHOUT_ARTIFACT + 1);
  });

  test("gives up at the deadline", async () => {
    let clock = 0;
    const reads = scripted([{ listed: false, jobs: [job("Assemble", "in_progress")] }]);
    const result = await waitForArtifact(reads, "artifact", producer, received, {
      deadlineMs: 30_000,
      now: () => clock,
      sleep: async (ms) => void (clock += ms),
      log: () => {},
    });
    expect(result).toEqual({ kind: "failed", reason: "artifact did not appear in time" });
  });

  test("fails after the producer shows no job for the grace period", async () => {
    const reads = scripted([{ listed: false, jobs: [] }]);
    const result = await waitForArtifact(reads, "artifact", producer, received, {
      sleep: async () => {},
      log: () => {},
    });
    expect(result).toEqual({ kind: "failed", reason: `${producer} started no jobs in this run` });
    expect(reads.polls).toBe(ABSENT_POLLS_WITHOUT_PRODUCER + 1);
  });

  test("ends with room for one last poll before the wait step's 60-minute timeout", () => {
    // A poll makes up to three GitHub reads, each retried for about 137
    // seconds, or two and one archive read.
    expect(DEADLINE_MS + 3 * 137_000).toBeLessThan(60 * 60_000);
    expect(DEADLINE_MS + 2 * 137_000 + ARCHIVE_READ_TIMEOUT_MS).toBeLessThan(60 * 60_000);
  });

  test("a listed artifact is not ready until it has been received", async () => {
    // The run's listing showed the artifact while a lookup half a second
    // later did not find it: being listed is not being downloadable.
    const reads = scripted([{ listed: true, jobs: [] }]);
    const receipts: Receipt[] = [
      { kind: "unavailable", reason: "GitHub cannot serve artifact 7 yet" },
      { kind: "unavailable", reason: "GitHub cannot serve artifact 7 yet" },
      { kind: "received" },
    ];
    const offered: ListedArtifact[] = [];
    const slept: number[] = [];
    const logs: string[] = [];
    const result = await waitForArtifact(
      reads,
      "artifact",
      producer,
      async (artifact) => {
        offered.push(artifact);
        return receipts.shift()!;
      },
      { sleep: async (ms) => void slept.push(ms), log: (line) => void logs.push(line) },
    );
    expect(result).toEqual({ kind: "ready" });
    expect(offered).toEqual([listed, listed, listed]);
    expect(slept).toEqual([10_000, 10_000]);
    expect(logs.filter((line) => line.includes("not downloadable"))).toHaveLength(2);
  });

  test("keeps the download tries across a listing that drops the artifact again", async () => {
    const reads = scripted([
      { listed: true, jobs: [] },
      { listed: false, jobs: [job("Assemble", "in_progress")] },
      { listed: true, jobs: [] },
    ]);
    let tries = 0;
    const result = await waitForArtifact(
      reads,
      "artifact",
      producer,
      async () => (++tries < 2 ? { kind: "unavailable", reason: "not yet" } : { kind: "received" }),
      { sleep: async () => {}, log: () => {} },
    );
    expect(result).toEqual({ kind: "ready" });
    expect(tries).toBe(2);
  });

  test("fails when a listed artifact never becomes downloadable", async () => {
    const reads = scripted([{ listed: true, jobs: [] }]);
    let tries = 0;
    const result = await waitForArtifact(
      reads,
      "artifact",
      producer,
      async () => {
        tries++;
        return { kind: "unavailable", reason: "GitHub cannot serve artifact 7 yet" };
      },
      { sleep: async () => {}, log: () => {} },
    );
    expect(result).toEqual({
      kind: "failed",
      reason: `artifact is listed but could not be downloaded in ${UNAVAILABLE_DOWNLOADS} tries: GitHub cannot serve artifact 7 yet`,
    });
    expect(tries).toBe(UNAVAILABLE_DOWNLOADS);
  });

  test("fails at once when the received artifact does not match its listing", async () => {
    const reads = scripted([{ listed: true, jobs: [] }]);
    let tries = 0;
    const result = await waitForArtifact(
      reads,
      "artifact",
      producer,
      async () => {
        tries++;
        return { kind: "failed", reason: "artifact 7 downloaded as sha256:def" };
      },
      { sleep: async () => {}, log: () => {} },
    );
    expect(result).toEqual({ kind: "failed", reason: "artifact 7 downloaded as sha256:def" });
    expect(tries).toBe(1);
  });

  test("a rate-limited 403 keeps waiting", async () => {
    let calls = 0;
    const reads: RunReads = {
      async listedArtifact() {
        if (calls++ < REFUSED_READS * 2) throw new GitHubReadError(403, "runs/42/artifacts", true);
        return listed;
      },
      async latestJobs() {
        return [];
      },
      downloadArtifact: unused,
    };
    const result = await waitForArtifact(reads, "artifact", producer, received, {
      sleep: async () => {},
      log: () => {},
    });
    expect(result).toEqual({ kind: "ready" });
  });

  test("fails after GitHub refuses the reads repeatedly", async () => {
    let calls = 0;
    const reads: RunReads = {
      async listedArtifact() {
        calls++;
        throw new GitHubReadError(403, "runs/42/artifacts");
      },
      async latestJobs() {
        return [];
      },
      downloadArtifact: unused,
    };
    const result = await waitForArtifact(reads, "artifact", producer, received, {
      sleep: async () => {},
      log: () => {},
    });
    expect(result.kind).toBe("failed");
    expect(calls).toBe(REFUSED_READS);
  });

  test("a server error between refused reads keeps waiting", async () => {
    const errors = [403, 403, 502, 403, 403];
    let calls = 0;
    const reads: RunReads = {
      async listedArtifact() {
        const status = errors[calls++];
        if (status) throw new GitHubReadError(status, "runs/42/artifacts");
        return listed;
      },
      async latestJobs() {
        return [];
      },
      downloadArtifact: unused,
    };
    const result = await waitForArtifact(reads, "artifact", producer, received, {
      sleep: async () => {},
      log: () => {},
    });
    expect(result).toEqual({ kind: "ready" });
  });

  test("a failed GitHub read keeps waiting", async () => {
    let calls = 0;
    const reads: RunReads = {
      async listedArtifact() {
        if (calls++ === 0) throw new Error("GitHub 502");
        return listed;
      },
      async latestJobs() {
        return [];
      },
      downloadArtifact: unused,
    };
    const logs: string[] = [];
    const result = await waitForArtifact(reads, "artifact", producer, received, {
      sleep: async () => {},
      log: (line) => void logs.push(line),
    });
    expect(result).toEqual({ kind: "ready" });
    expect(logs.some((line) => line.includes("GitHub 502"))).toBe(true);
  });
});

describe("githubRunReads", () => {
  test("matches the exact unexpired artifact and pages every latest job", async () => {
    const urls: string[] = [];
    const fetcher = (async (url: string) => {
      urls.push(url);
      if (url.includes("/artifacts?"))
        return Response.json({
          artifacts: [
            { name: "artifact-runtime-containers-abc", expired: true },
            { name: "artifact-runtime-containers-abcd", expired: false },
          ],
        });
      const page = Number(new URL(url).searchParams.get("page"));
      const rows = Array.from({ length: page === 1 ? 100 : 3 }, (_, index) => ({
        name: `job ${page}-${index}`,
        status: "completed",
        conclusion: "success",
      }));
      return Response.json({ total_count: 103, jobs: rows });
    }) as unknown as typeof fetch;
    const reads = githubRunReads("o/r", "42", "token", fetcher, { delaysMs: [] });

    expect(await reads.listedArtifact("artifact-runtime-containers-abc")).toBeUndefined();
    expect((await reads.latestJobs()).length).toBe(103);
    expect(urls).toEqual([
      "https://api.github.com/repos/o/r/actions/runs/42/artifacts?name=artifact-runtime-containers-abc&per_page=100",
      "https://api.github.com/repos/o/r/actions/runs/42/jobs?filter=latest&per_page=100&page=1",
      "https://api.github.com/repos/o/r/actions/runs/42/jobs?filter=latest&per_page=100&page=2",
    ]);
  });

  test("tells a rate-limited 403 from a refused read", async () => {
    const answer = (headers: Record<string, string>, status = 403) =>
      githubRunReads(
        "o/r",
        "42",
        "token",
        (async () => new Response("no", { status, headers })) as unknown as typeof fetch,
        { delaysMs: [] },
      )
        .listedArtifact("a")
        .then(
          () => undefined,
          (error: GitHubReadError) => ({ refused: error.refused, rateLimited: error.rateLimited }),
        );
    expect(await answer({ "x-ratelimit-remaining": "0" })).toEqual({
      refused: false,
      rateLimited: true,
    });
    expect(await answer({ "retry-after": "60" })).toEqual({ refused: false, rateLimited: true });
    expect(await answer({ "x-ratelimit-remaining": "4000" })).toEqual({
      refused: true,
      rateLimited: false,
    });
    expect(await answer({}, 404)).toEqual({ refused: true, rateLimited: false });
  });

  test("a failed read throws instead of looking like a missing artifact", async () => {
    const fetcher = (async () => new Response("nope", { status: 403 })) as unknown as typeof fetch;
    const reads = githubRunReads("o/r", "42", "token", fetcher, { delaysMs: [] });
    await expect(reads.listedArtifact("a")).rejects.toThrow("GitHub 403");
  });

  test("reads the listed artifact's id, size and digest", async () => {
    const answer = (artifacts: unknown[]) =>
      githubRunReads(
        "o/r",
        "42",
        "token",
        (async () => Response.json({ artifacts })) as unknown as typeof fetch,
        { delaysMs: [] },
      ).listedArtifact("a");
    expect(
      await answer([
        { id: 1, name: "a", expired: true, size_in_bytes: 1, digest: "sha256:old" },
        { id: 2, name: "a", expired: false, size_in_bytes: 3, digest: "sha256:abc" },
      ]),
    ).toEqual({ id: 2, sizeInBytes: 3, digest: "sha256:abc" });
    expect(await answer([{ id: 2, name: "a", size_in_bytes: 0 }])).toEqual({
      id: 2,
      sizeInBytes: 0,
      digest: null,
    });
    await expect(
      answer([
        { id: 2, name: "a", size_in_bytes: 3 },
        { id: 3, name: "a", size_in_bytes: 3 },
      ]),
    ).rejects.toThrow("lists 2 artifacts named a");
  });

  describe("downloadArtifact", () => {
    const storage = "https://storage.example/artifact-7.zip?sig=x";
    async function download(answers: Record<string, () => Response>) {
      const calls: { url: string; authorization: string | null; redirect: string | undefined }[] =
        [];
      const fetcher = (async (url: string, init: RequestInit = {}) => {
        calls.push({
          url,
          authorization: new Headers(init.headers).get("authorization"),
          redirect: init.redirect,
        });
        return answers[url]!();
      }) as unknown as typeof fetch;
      const directory = await mkdtemp(join(tmpdir(), "wait-for-run-artifact-"));
      const file = join(directory, "a.zip");
      try {
        const result = await githubRunReads("o/r", "42", "token", fetcher, {
          delaysMs: [],
        }).downloadArtifact(listed, file);
        const bytes = await readFile(file, "utf8").catch(() => undefined);
        return { result, bytes, calls };
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
    const zipUrl = "https://api.github.com/repos/o/r/actions/artifacts/7/zip";

    test("follows GitHub's redirect to storage without the token", async () => {
      const { result, bytes, calls } = await download({
        [zipUrl]: () => new Response(null, { status: 302, headers: { location: storage } }),
        [storage]: () => new Response("zip"),
      });
      expect(result).toBe(true);
      expect(bytes).toBe("zip");
      expect(calls).toEqual([
        { url: zipUrl, authorization: "Bearer token", redirect: "manual" },
        { url: storage, authorization: null, redirect: undefined },
      ]);
    });

    test("a 404 from GitHub or storage means not downloadable yet", async () => {
      expect(
        (await download({ [zipUrl]: () => new Response("Not Found", { status: 404 }) })).result,
      ).toBe(false);
      expect(
        (
          await download({
            [zipUrl]: () => new Response(null, { status: 302, headers: { location: storage } }),
            [storage]: () => new Response("BlobNotFound", { status: 404 }),
          })
        ).result,
      ).toBe(false);
    });

    test("an expired or refused artifact throws", async () => {
      await expect(
        download({ [zipUrl]: () => new Response("Gone", { status: 410 }) }),
      ).rejects.toThrow("GitHub 410 for artifacts/7/zip");
      await expect(
        download({ [zipUrl]: () => new Response("no", { status: 403 }) }),
      ).rejects.toThrow("GitHub 403");
      await expect(
        download({
          [zipUrl]: () => new Response(null, { status: 302, headers: { location: storage } }),
          [storage]: () => new Response("denied", { status: 403 }),
        }),
      ).rejects.toThrow("artifact storage answered 403");
    });
  });
});

describe("receiveInto", () => {
  const bytes = "zip archive bytes";
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const artifact: ListedArtifact = { id: 7, sizeInBytes: bytes.length, digest };

  async function receive(
    offered: ListedArtifact,
    served: string | undefined,
    prepare?: (directory: string) => Promise<void>,
  ) {
    const root = await mkdtemp(join(tmpdir(), "wait-for-run-artifact-"));
    const directory = join(root, "artifact-runtime");
    const downloads: string[] = [];
    const extracted: { archive: string; bytes: string }[] = [];
    try {
      await prepare?.(directory);
      const receipt = await receiveInto(
        {
          async downloadArtifact(_artifact, file) {
            downloads.push(file);
            if (served === undefined) return false;
            await writeFile(file, served);
            return true;
          },
        },
        directory,
        async (archive, into) => {
          expect(into).toBe(directory);
          extracted.push({ archive, bytes: await readFile(archive, "utf8") });
        },
      )(offered);
      return { receipt, downloads, extracted, left: await readdir(root), directory };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  test("extracts the archive once its size and digest match the listing", async () => {
    const { receipt, downloads, extracted, left, directory } = await receive(artifact, bytes);
    expect(receipt).toEqual({ kind: "received" });
    expect(downloads).toEqual([`${directory}.zip`]);
    expect(extracted).toEqual([{ archive: `${directory}.zip`, bytes }]);
    // The archive does not outlive the receipt.
    expect(left).toEqual(["artifact-runtime"]);
  });

  test("an artifact without a digest is not finalized yet", async () => {
    const { receipt, downloads } = await receive({ ...artifact, digest: null }, bytes);
    expect(receipt).toEqual({ kind: "unavailable", reason: "artifact 7 has no sha256 digest yet" });
    expect(downloads).toEqual([]);
  });

  test("an artifact GitHub cannot serve yet is unavailable", async () => {
    const { receipt, extracted } = await receive(artifact, undefined);
    expect(receipt).toEqual({ kind: "unavailable", reason: "GitHub cannot serve artifact 7 yet" });
    expect(extracted).toEqual([]);
  });

  test("a size or digest mismatch fails without extracting", async () => {
    const short = await receive(artifact, bytes.slice(1));
    expect(short.receipt).toEqual({
      kind: "failed",
      reason: `artifact 7 downloaded ${bytes.length - 1} bytes, but the listing says ${bytes.length}`,
    });
    const changed = await receive(artifact, bytes.toUpperCase());
    expect(changed.receipt.kind).toBe("failed");
    expect(changed.receipt.kind === "failed" && changed.receipt.reason).toContain(
      `but the listing says ${digest}`,
    );
    for (const { extracted, left } of [short, changed]) {
      expect(extracted).toEqual([]);
      expect(left).toEqual([]);
    }
  });

  test("refuses to extract over existing files", async () => {
    const { receipt, extracted } = await receive(artifact, bytes, async (directory) => {
      await rm(directory, { recursive: true, force: true });
      await Bun.write(join(directory, "stale"), "old");
    });
    expect(receipt.kind).toBe("failed");
    expect(extracted).toEqual([]);
  });
});
