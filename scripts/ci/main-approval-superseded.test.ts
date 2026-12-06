import { expect, spyOn, test } from "bun:test";
import {
  cadenceApi,
  inspectParkedRun,
  inspectQueuedRun,
  supersededParkedRuns,
  isVersionMerge,
  startedJobCount,
  supersededQueuedRuns,
  dueMainRun,
  mainCiInterval,
  retryableMainRun,
  type MainRun,
  type ParkedRun,
  type QueuedRun,
} from "./main-approval-superseded";

const now = Date.parse("2026-10-25T16:00:00Z");
const hoursAgo = (h: number) => new Date(now - h * 3_600_000).toISOString();
const run = (id: number, h: number, extra: Partial<ParkedRun> = {}): ParkedRun => ({
  id,
  headSha: `${id}`.padStart(40, "a"),
  createdAt: hoursAgo(h),
  pendingEnvironments: ["public-release"],
  activeJobs: 0,
  ...extra,
});

test("keeps the newest five parked runs and cancels older superseded ones", () => {
  const runs = Array.from({ length: 8 }, (_, i) => run(100 + i, 10 + i));
  expect(supersededParkedRuns(runs, "f".repeat(40), now)).toEqual([105, 106, 107]);
});

test("never cancels runs younger than three hours or the current main SHA", () => {
  const runs = [
    ...Array.from({ length: 5 }, (_, i) => run(10 + i, 1)),
    run(20, 2),
    run(21, 20, { headSha: "c".repeat(40) }),
    run(22, 20),
  ];
  expect(supersededParkedRuns(runs, "c".repeat(40), now)).toEqual([22]);
});

test("never cancels runs with running jobs or other pending environments", () => {
  const runs = [
    ...Array.from({ length: 5 }, (_, i) => run(10 + i, 1)),
    run(30, 20, { activeJobs: 1 }),
    run(31, 20, { pendingEnvironments: ["public-release", "package-release"] }),
    run(32, 20, { pendingEnvironments: [] }),
    run(33, 20),
  ];
  expect(supersededParkedRuns(runs, "f".repeat(40), now)).toEqual([33]);
});

test("cancels only not-started main runs older than the newest main run", () => {
  const queuedRun = (id: number, created: number, extra: Partial<QueuedRun> = {}): QueuedRun => ({
    id,
    headSha: String(id).repeat(40).slice(0, 40),
    createdAt: hoursAgo(created),
    runAttempt: 1,
    runStartedAt: hoursAgo(created),
    startedJobs: 0,
    versionMerge: false,
    ...extra,
  });
  const queued = [
    queuedRun(1, 30),
    queuedRun(2, 20, { runAttempt: 2, runStartedAt: hoursAgo(2) }),
    queuedRun(3, 20, { runAttempt: 3, runStartedAt: hoursAgo(7) }),
    queuedRun(4, 1),
  ];
  // The newest main run is itself queued: it is kept. A recent re-run is kept.
  expect(supersededQueuedRuns(queued, hoursAgo(1), "f".repeat(40), now)).toEqual([1, 3]);
  // A newer run already started: every older not-started run is superseded.
  expect(supersededQueuedRuns(queued, hoursAgo(0), "f".repeat(40), now)).toEqual([1, 3, 4]);
  expect(supersededQueuedRuns(queued, "not a date", "f".repeat(40), now)).toEqual([]);
});

test("keeps started runs, the main SHA and Version merges", () => {
  const base = {
    createdAt: hoursAgo(5),
    runAttempt: 1,
    runStartedAt: hoursAgo(5),
    versionMerge: false,
  };
  const queued: QueuedRun[] = [
    { ...base, id: 1, headSha: "a".repeat(40), startedJobs: 3 },
    { ...base, id: 2, headSha: "b".repeat(40), startedJobs: Infinity },
    { ...base, id: 3, headSha: "c".repeat(40), startedJobs: 0 },
    {
      ...base,
      id: 4,
      headSha: "d".repeat(40),
      startedJobs: 0,
      versionMerge: true,
    },
    { ...base, id: 5, headSha: "e".repeat(40), startedJobs: 0 },
  ];
  expect(supersededQueuedRuns(queued, hoursAgo(0), "c".repeat(40), now)).toEqual([5]);
});

test("counts started jobs and treats an incomplete page as started", () => {
  const job = (status: string, conclusion: string | null = null) => ({
    status,
    conclusion,
  });
  const page = (jobs: ReturnType<typeof job>[], total = jobs.length) => ({
    total_count: total,
    jobs,
  });
  // A main push skips the dispatch-only admission job within a second.
  expect(startedJobCount(page([job("completed", "skipped"), job("queued"), job("waiting")]))).toBe(
    0,
  );
  expect(
    startedJobCount(page([job("queued"), job("in_progress"), job("completed", "success")])),
  ).toBe(2);
  expect(startedJobCount(page([job("queued")], 101))).toBe(Infinity);
  expect(isVersionMerge("chore: version packages (#5772)")).toBe(true);
  expect(
    isVersionMerge("Merge pull request #5786 from Cloudgeni-ai/changeset-release/main\n\nVersion"),
  ).toBe(true);
  expect(isVersionMerge("Batch 1a2b: PR #5786 from changeset-release/main")).toBe(true);
  expect(isVersionMerge("fix: version packages are read")).toBe(false);
  expect(isVersionMerge("docs: x\n\nfrom changeset-release/main")).toBe(false);
});

test("re-runs the newest deferred main SHA on the main CI cadence", () => {
  const main = (id: number, h: number, extra: Partial<MainRun> = {}): MainRun => ({
    id,
    headSha: `${id}`.padStart(40, "b"),
    runAttempt: 1,
    runStartedAt: hoursAgo(h),
    status: "completed",
    conclusion: "cancelled",
    versionMerge: false,
    ...extra,
  });
  const head = main(3, 0.1);
  const sha = head.headSha;
  // The last full run (a re-run) started 40 minutes ago and finished.
  const full = main(2, 0.67, { runAttempt: 2, conclusion: "success" });
  expect(dueMainRun([head, full], sha, now)).toBe(3);
  // Not yet: the last full run started 20 minutes ago.
  expect(dueMainRun([head, { ...full, runStartedAt: hoursAgo(0.33) }], sha, now)).toBeNull();
  // Not while a full run is in progress, but a run parked on approval is done.
  expect(
    dueMainRun([head, { ...full, status: "in_progress", conclusion: null }], sha, now),
  ).toBeNull();
  expect(dueMainRun([head, { ...full, status: "waiting", conclusion: null }], sha, now)).toBe(3);
  // A Version merge's first attempt is a full run.
  expect(
    dueMainRun([head, main(2, 0.2, { versionMerge: true, status: "in_progress" })], sha, now),
  ).toBeNull();
  // Nothing to do when main's run is already full, still starting, or a Version merge.
  expect(dueMainRun([{ ...head, runAttempt: 2, conclusion: "success" }], sha, now)).toBeNull();
  expect(dueMainRun([{ ...head, status: "in_progress", conclusion: null }], sha, now)).toBeNull();
  expect(dueMainRun([{ ...head, versionMerge: true }], sha, now)).toBeNull();
  // With no full run listed, main is due.
  expect(dueMainRun([head], sha, now)).toBe(3);
  expect(dueMainRun([head], "c".repeat(40), now)).toBeNull();
  // A longer configured interval waits for it.
  expect(dueMainRun([head, full], sha, now, mainCiInterval("60"))).toBeNull();
  // Below five minutes falls back to the default.
  expect(dueMainRun([head, full], sha, now, mainCiInterval("2"))).toBe(3);
  expect(mainCiInterval(undefined)).toBe(30 * 60_000);
  expect(mainCiInterval("abc")).toBe(30 * 60_000);
});

test("retries the newest full main run's failed jobs once", () => {
  const fullRun = (id: number, h: number, extra: Partial<MainRun> = {}): MainRun => ({
    id,
    headSha: `${id}`.padStart(40, "b"),
    runAttempt: 2,
    runStartedAt: hoursAgo(h),
    status: "completed",
    conclusion: "failure",
    versionMerge: false,
    ...extra,
  });
  const deferred = fullRun(4, 0.1, { runAttempt: 1, conclusion: "cancelled" });
  expect(retryableMainRun([deferred, fullRun(3, 0.5)])).toBe(3);
  // Only the newest full run: an older failure was superseded.
  expect(
    retryableMainRun([fullRun(3, 0.5, { conclusion: "success" }), fullRun(2, 1.5)]),
  ).toBeNull();
  // Once only: a failure on the retry stays failed.
  expect(retryableMainRun([fullRun(3, 0.5, { runAttempt: 3 })])).toBeNull();
  // Not while it runs, not after success or cancellation, not for Version merges.
  expect(
    retryableMainRun([fullRun(3, 0.5, { status: "in_progress", conclusion: null })]),
  ).toBeNull();
  expect(retryableMainRun([fullRun(3, 0.5, { conclusion: "success" })])).toBeNull();
  expect(retryableMainRun([fullRun(3, 0.5, { conclusion: "cancelled" })])).toBeNull();
  expect(retryableMainRun([fullRun(3, 0.5, { runAttempt: 1, versionMerge: true })])).toBeNull();
  expect(retryableMainRun([deferred])).toBeNull();
});

test("a read survives one gateway error; a mutation is sent once", async () => {
  const calls: string[] = [];
  const statuses = [502, 200, 502];
  const fetcher = (async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
    const status = statuses.shift() ?? 200;
    return new Response(status === 200 ? JSON.stringify({ sha: "abc" }) : "bad gateway", {
      status,
    });
  }) as typeof fetch;
  const api = cadenceApi("o/r", "t", fetcher, { delaysMs: [0, 0], sleep: async () => {} });

  // Pass 41124205906 ended on exactly this: one 502 on a read.
  expect(await api("commits/main")).toEqual({ sha: "abc" });
  await expect(api("actions/runs/1/cancel", { method: "POST" })).rejects.toThrow(
    "POST actions/runs/1/cancel: 502",
  );
  expect(calls).toEqual([
    "GET /repos/o/r/commits/main",
    "GET /repos/o/r/commits/main",
    "POST /repos/o/r/actions/runs/1/cancel",
  ]);
});

/** Answers each request with the next reply: a status, or a 200 or 502 whose body resets. */
const scriptedFetcher = (replies: (number | "reset" | "502 reset")[], calls: string[]) =>
  (async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
    const reply = replies.shift() ?? 200;
    const body = new ReadableStream({
      start(controller) {
        if (typeof reply === "string")
          return controller.error(new Error("ECONNRESET socket hang up"));
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ total_count: 0 })));
        controller.close();
      },
    });
    const status = reply === "reset" ? 200 : reply === "502 reset" ? 502 : reply;
    return new Response(body, { status });
  }) as typeof fetch;

test("a read whose body resets mid-download is retried; a mutation's is not re-sent", async () => {
  // A heavy re-run's 67-job list reset while downloading on every pass.
  const calls: string[] = [];
  const fetcher = scriptedFetcher(["reset", 200, "reset"], calls);
  const api = cadenceApi("o/r", "t", fetcher, { delaysMs: [0, 0], sleep: async () => {} });

  expect(await api("actions/runs/1/jobs")).toEqual({ total_count: 0 });
  await expect(api("actions/runs/1/rerun", { method: "POST" })).rejects.toThrow("ECONNRESET");
  expect(calls).toEqual([
    "GET /repos/o/r/actions/runs/1/jobs",
    "GET /repos/o/r/actions/runs/1/jobs",
    "POST /repos/o/r/actions/runs/1/rerun",
  ]);
});

test("gateway errors and body resets share one retry budget", async () => {
  const calls: string[] = [];
  const slept: number[] = [];
  // A gateway error whose body also reset must still get its retry.
  const fetcher = scriptedFetcher(["502 reset", "reset", 502, "reset", 200], calls);
  const api = cadenceApi("o/r", "t", fetcher, {
    delaysMs: [1, 2, 3],
    sleep: async (ms) => void slept.push(ms),
  });

  await expect(api("actions/runs/1/jobs")).rejects.toThrow("ECONNRESET");
  expect(calls).toHaveLength(4);
  expect(slept).toEqual([1, 2, 3]);
});

test("a run whose state stays unreadable is kept, and the pass goes on", async () => {
  // Passes 47659657428 and 47687888577 ended on exactly this: a heavy re-run's
  // job list returned 502 (or reset) on every retry.
  const listed = (id: number) => ({
    id,
    head_sha: `${id}`.padStart(40, "a"),
    created_at: hoursAgo(10),
    run_attempt: 1,
    run_started_at: hoursAgo(10),
    head_commit: { message: "fix: x" },
  });
  // Run 1's deployments read works but its job list fails: a partial read must
  // not mix fresh deployments with a default job count.
  const api = async (path: string) => {
    if (path.startsWith("actions/runs/1/jobs")) throw new Error(`GET ${path}: 502`);
    if (path.endsWith("/pending_deployments")) return [{ environment: { name: "public-release" } }];
    return { total_count: 1, jobs: [{ status: "waiting", conclusion: null }] };
  };
  const log = spyOn(console, "log").mockImplementation(() => {});

  const unreadableParked = await inspectParkedRun(api, listed(1));
  const readableParked = await inspectParkedRun(api, listed(2));
  const unreadableQueued = await inspectQueuedRun(api, listed(1));
  const readableQueued = await inspectQueuedRun(api, listed(2));
  const lines = log.mock.calls.map((c) => c.join(" "));
  log.mockRestore();

  expect(lines).toEqual([
    "::warning::parked run 1 unreadable, kept: GET actions/runs/1/jobs?filter=latest&per_page=100: 502",
    "::warning::queued run 1 unreadable, kept: GET actions/runs/1/jobs?filter=latest&per_page=100: 502",
  ]);
  expect(unreadableParked).toMatchObject({
    activeJobs: 1,
    pendingEnvironments: [],
    unreadable: true,
  });
  expect(readableParked).toMatchObject({ activeJobs: 0, pendingEnvironments: ["public-release"] });
  expect(readableParked.unreadable).toBeUndefined();
  const parked = [unreadableParked, readableParked, ...[3, 4, 5, 6, 7].map((id) => run(id, 9))];
  expect(supersededParkedRuns(parked, "f".repeat(40), now)).toEqual([2]);

  expect(unreadableQueued).toMatchObject({ startedJobs: Infinity, unreadable: true });
  expect(readableQueued.startedJobs).toBe(0);
  expect(
    supersededQueuedRuns([unreadableQueued, readableQueued], hoursAgo(0), "f".repeat(40), now),
  ).toEqual([2]);
});
