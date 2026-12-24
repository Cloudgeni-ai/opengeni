import { describe, expect, test } from "bun:test";
import {
  CI_WORKFLOW,
  DEFAULT_SETTINGS,
  decide,
  inBatchChanges,
  isControlPlane,
  nextBatch,
  numberTaken,
  numberedFiles,
  ownMembers,
  parseManifest,
  renderManifest,
  runningBatches,
  squashTitle,
  verdict,
  type Action,
  type Batch,
  type BatchRun,
  type Manifest,
  type QueuedPull,
} from "./model";

const MINUTE = 60_000;
const NOW = 1_800_000_000_000;
const ONE_AT_A_TIME = { ...DEFAULT_SETTINGS, concurrentBatches: 1 };
const sha = (n: number) => n.toString(16).padStart(40, "0");
const MAIN = sha(0xa);

function pull(number: number, extra: Partial<QueuedPull> = {}): QueuedPull {
  return {
    number,
    title: `Change ${number}`,
    headSha: sha(number),
    queuedAt: NOW - 30 * MINUTE + number,
    greenAt: NOW - 20 * MINUTE,
    conflict: null,
    parked: null,
    renumber: [],
    regenerate: false,
    slots: [],
    priority: false,
    version: false,
    behind: false,
    controlPlane: false,
    ...extra,
  };
}

function run(extra: Partial<BatchRun> = {}): BatchRun {
  return {
    id: 1,
    workflow: CI_WORKFLOW,
    status: "completed",
    conclusion: "success",
    attempt: 1,
    url: "https://github.com/o/r/actions/runs/1",
    ...extra,
  };
}

function batch(numbers: number[], extra: Partial<Batch> = {}, pending: number[][] = []): Batch {
  const manifest: Manifest = {
    schemaVersion: 2,
    id: "0123456789ab",
    base: MAIN,
    members: numbers.map((number) => ({
      number,
      title: `Change ${number}`,
      head: sha(number),
      tree: sha(1000 + number),
    })),
    pending,
  };
  return {
    branch: `batch/${manifest.id}`,
    tip: sha(999),
    manifest,
    createdAt: NOW - 10 * MINUTE,
    runs: [run()],
    ...extra,
  };
}

const observe = (pulls: QueuedPull[], batches: Batch[] = []) => ({
  now: NOW,
  mainSha: MAIN,
  pulls,
  batches,
});

describe("verdict", () => {
  test("waits for CI to appear, then gives up after the start timeout", () => {
    expect(verdict(batch([1], { runs: [] }), NOW, DEFAULT_SETTINGS).kind).toBe("running");
    const old = batch([1], { runs: [], createdAt: NOW - 11 * MINUTE });
    expect(verdict(old, NOW, DEFAULT_SETTINGS).kind).toBe("missing");
  });

  test("needs every workflow on the tip to finish and pass", () => {
    const other = run({
      id: 2,
      workflow: ".github/workflows/other.yml",
      status: "in_progress",
    });
    expect(verdict(batch([1], { runs: [run(), other] }), NOW, DEFAULT_SETTINGS).kind).toBe(
      "running",
    );
    const skipped = run({
      id: 2,
      workflow: ".github/workflows/other.yml",
      conclusion: "skipped",
    });
    expect(verdict(batch([1], { runs: [run(), skipped] }), NOW, DEFAULT_SETTINGS).kind).toBe(
      "passed",
    );
  });

  test("retries failed jobs once before failing", () => {
    const failed = run({ conclusion: "failure" });
    expect(verdict(batch([1], { runs: [failed] }), NOW, DEFAULT_SETTINGS)).toEqual({
      kind: "retry",
      runs: [failed],
    });
    const again = run({ conclusion: "failure", attempt: 2 });
    expect(verdict(batch([1], { runs: [again] }), NOW, DEFAULT_SETTINGS).kind).toBe("failed");
  });

  test("a run GitHub will not run again fails the batch without a retry", () => {
    // GitHub refused to run it again: the failure stands without a retry.
    const final = run({ conclusion: "failure", attempt: 1, final: true });
    const retryable = run({ id: 2, conclusion: "failure", attempt: 1 });
    expect(verdict(batch([1, 2], { runs: [retryable, final] }), NOW, DEFAULT_SETTINGS)).toEqual({
      kind: "failed",
      runs: [retryable, final],
    });
    // Also while another run's retry is still going: the batch fails either way.
    const retrying = run({ id: 2, status: "queued", conclusion: null, attempt: 2 });
    expect(verdict(batch([1, 2], { runs: [retrying, final] }), NOW, DEFAULT_SETTINGS)).toEqual({
      kind: "failed",
      runs: [final],
    });
  });

  test("a run GitHub never started rebuilds the batch instead of waiting for it", () => {
    const never = run({ id: 2, status: "queued", conclusion: null, neverStarted: true });
    expect(verdict(batch([1], { runs: [run(), never] }), NOW, DEFAULT_SETTINGS).kind).toBe(
      "missing",
    );
    // A real failure elsewhere is still judged as one.
    const final = run({ conclusion: "failure", attempt: 1, final: true });
    expect(verdict(batch([1], { runs: [final, never] }), NOW, DEFAULT_SETTINGS)).toEqual({
      kind: "failed",
      runs: [final],
    });
  });

  test("a run GitHub cancelled is retried instead of bisected, up to three attempts", () => {
    // A job past its time limit during a GitHub outage cancels the run after
    // its one ordinary retry; the PRs in the batch did nothing wrong.
    const cancelled = run({
      conclusion: "cancelled",
      attempt: 2,
      failedJobs: ["Workload image builds"],
    });
    const group = batch([1, 2, 3, 4], { runs: [cancelled] });
    group.manifest.blame = ["Workload image builds"];
    expect(verdict(group, NOW, DEFAULT_SETTINGS)).toEqual({
      kind: "retry",
      runs: [cancelled],
    });
    // A run that is cancelled every time is judged, so a hanging test still fails.
    const third = run({ conclusion: "cancelled", attempt: 3 });
    expect(verdict(batch([1, 2], { runs: [third] }), NOW, DEFAULT_SETTINGS).kind).toBe("failed");
    // A real failure next to the cancelled run is evidence against the batch.
    const failure = run({ id: 2, conclusion: "failure", attempt: 2 });
    expect(verdict(batch([1, 2], { runs: [cancelled, failure] }), NOW, DEFAULT_SETTINGS).kind).toBe(
      "failed",
    );
  });

  test("a bisected group failing only in blamed jobs is judged without a retry; nothing else is", () => {
    const blamed = (numbers: number[], failedJobs: string[] | null) => {
      const b = batch(numbers, {
        runs: [run({ conclusion: "failure", failedJobs })],
      });
      b.manifest.blame = ["Typecheck and unit tests", "Unit tests (shard 3/12)"];
      return verdict(b, NOW, DEFAULT_SETTINGS);
    };
    expect(blamed([1, 2], ["Unit tests (shard 3/12)"])).toMatchObject({
      kind: "failed",
      repeated: true,
    });
    // One PR, a job not blamed, a run whose jobs are unknown or none failed: retried.
    expect(blamed([1], ["Unit tests (shard 3/12)"]).kind).toBe("retry");
    expect(
      blamed([1, 2], ["Unit tests (shard 3/12)", "Real-service and recovery tests"]).kind,
    ).toBe("retry");
    expect(blamed([1, 2], null).kind).toBe("retry");
    expect(blamed([1, 2], []).kind).toBe("retry");
    // Without a bisection's blame every failure is retried, as before.
    const plain = batch([1, 2], {
      runs: [run({ conclusion: "failure", failedJobs: ["Unit tests (shard 3/12)"] })],
    });
    expect(verdict(plain, NOW, DEFAULT_SETTINGS).kind).toBe("retry");
  });
});

describe("nextBatch", () => {
  test("waits for the batching window, then takes ready PRs in queue order", () => {
    const fresh = [pull(2, { greenAt: NOW - MINUTE }), pull(1, { greenAt: NOW - MINUTE })];
    expect(nextBatch(fresh, [], NOW, DEFAULT_SETTINGS)).toEqual({
      kind: "wait",
      until: NOW - MINUTE + DEFAULT_SETTINGS.windowMs,
    });
    const action = nextBatch(
      [pull(2), pull(1), pull(3, { greenAt: null })],
      [],
      NOW,
      DEFAULT_SETTINGS,
    );
    expect(action?.kind === "build" && action.members.map((p) => p.number)).toEqual([1, 2]);
  });

  test("does not wait once the batch is full", () => {
    const pulls = [1, 2, 3].map((n) => pull(n, { greenAt: NOW }));
    const action = nextBatch(pulls, [], NOW, {
      ...DEFAULT_SETTINGS,
      maxBatch: 2,
    });
    expect(action?.kind === "build" && action.members.map((p) => p.number)).toEqual([1, 2]);
  });

  test("runs CI and Version changes alone", () => {
    const control = [pull(1, { controlPlane: true }), pull(2)];
    const first = nextBatch(control, [], NOW, DEFAULT_SETTINGS);
    expect(first?.kind === "build" && first.members.map((p) => p.number)).toEqual([1]);
    const later = nextBatch(
      [pull(1), pull(2, { controlPlane: true }), pull(3)],
      [],
      NOW,
      DEFAULT_SETTINGS,
    );
    expect(later?.kind === "build" && later.members.map((p) => p.number)).toEqual([1, 3]);
    const barrier = nextBatch(
      [pull(1), pull(2, { version: true }), pull(3)],
      [],
      NOW,
      DEFAULT_SETTINGS,
    );
    // A queued Version PR holds the queue, so it goes first and alone.
    expect(barrier?.kind === "build" && barrier.members.map((p) => p.number)).toEqual([2]);
  });

  test("a queued Version PR holds everything else until it is green and current", () => {
    const others = [pull(1), pull(2, { priority: true }), pull(3, { controlPlane: true })];
    const waiting = pull(5, {
      version: true,
      greenAt: null,
      headAt: NOW - 60_000,
    });
    expect(nextBatch([...others, waiting], [[1], [2]], NOW, DEFAULT_SETTINGS)).toEqual({
      kind: "hold",
      number: 5,
      headSha: waiting.headSha,
      headAt: NOW - 60_000,
      behind: false,
    });
    const behind = pull(5, { version: true, behind: true });
    expect(nextBatch([...others, behind], [], NOW, DEFAULT_SETTINGS)).toMatchObject({
      kind: "hold",
      number: 5,
      behind: true,
    });
    // Green and current: it builds alone and keeps a bisection for later.
    const green = pull(5, { version: true });
    expect(nextBatch([...others, green], [[1], [2]], NOW, DEFAULT_SETTINGS)).toEqual({
      kind: "build",
      members: [green],
      pending: [[1], [2]],
    });
  });

  test("a running batch finishes while a Version PR holds the queue", () => {
    const waiting = pull(5, { version: true, greenAt: null });
    const running = batch([1, 2], {
      runs: [run({ status: "in_progress", conclusion: null })],
    });
    expect(decide(observe([pull(1), pull(2), waiting], [running]))).toEqual([]);
    const passed = batch([1, 2], { runs: [run()] });
    expect(decide(observe([pull(1), pull(2), pull(3), waiting], [passed]))).toEqual([
      { kind: "land", batch: passed },
      {
        kind: "hold",
        number: 5,
        headSha: waiting.headSha,
        headAt: 0,
        behind: false,
      },
    ]);
  });

  test("priority PRs go first, together, and ready PRs fill the batch", () => {
    const pulls = [pull(1), pull(2, { priority: true }), pull(3, { priority: true })];
    const action = nextBatch(pulls, [], NOW, DEFAULT_SETTINGS);
    expect(action?.kind === "build" && action.members.map((p) => p.number)).toEqual([2, 3, 1]);
  });

  test("a lone priority PR does not wait for the window or take a round alone", () => {
    // Ready only just now, so a normal batch of them would wait for the window.
    const fresh = { queuedAt: NOW - 1000, greenAt: NOW };
    const pulls = [
      pull(1, fresh),
      pull(2, { ...fresh, controlPlane: true }),
      pull(3, fresh),
      pull(4, { ...fresh, priority: true }),
    ];
    expect(nextBatch([pull(1, fresh)], [], NOW, DEFAULT_SETTINGS)).toMatchObject({
      kind: "wait",
    });
    const action = nextBatch(pulls, [], NOW, DEFAULT_SETTINGS);
    // The CI change still runs alone later.
    expect(action).toMatchObject({ kind: "build", pending: [] });
    expect(action?.kind === "build" && action.members.map((p) => p.number)).toEqual([4, 1, 3]);
  });

  test("a CI change runs next once the PRs queued before it are done, though newer ones keep arriving", () => {
    let queue = [
      ...Array.from({ length: 14 }, (_, i) => pull(i + 1)),
      pull(15, { controlPlane: true }),
    ];
    const batches: number[][] = [];
    for (let next = 100; batches.length < 3; next += 20) {
      // More than a full batch of ordinary PRs arrives behind it before every build.
      queue.push(...Array.from({ length: 20 }, (_, i) => pull(next + i)));
      const action = nextBatch(queue, [], NOW, DEFAULT_SETTINGS);
      if (action?.kind !== "build") throw new Error("nothing was built");
      const built = action.members.map((p) => p.number);
      batches.push(built);
      queue = queue.filter((p) => !built.includes(p.number));
    }
    expect(batches).toEqual([
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      [13, 14, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109],
      [15],
    ]);
  });

  test("the filled priority batch keeps maxBatch and numbered-file rules", () => {
    const slot = "packages/db/drizzle/1072";
    const pulls = [
      pull(1, { slots: [slot] }),
      pull(2),
      pull(3),
      pull(4, { priority: true, slots: [slot] }),
    ];
    const action = nextBatch(pulls, [], NOW, {
      ...DEFAULT_SETTINGS,
      maxBatch: 2,
    });
    expect(action?.kind === "build" && action.members.map((p) => p.number)).toEqual([4, 2]);
  });

  test("a priority CI change still runs alone, before the fill", () => {
    const pulls = [pull(1), pull(2, { priority: true, controlPlane: true }), pull(3)];
    const action = nextBatch(pulls, [], NOW, DEFAULT_SETTINGS);
    expect(action?.kind === "build" && action.members.map((p) => p.number)).toEqual([2]);
  });

  test("a new priority PR goes ahead of a failed batch's split without any fill", () => {
    const action = nextBatch(
      [pull(1), pull(2), pull(3), pull(4), pull(5, { priority: true, queuedAt: NOW })],
      [[1, 2], [3]],
      NOW,
      DEFAULT_SETTINGS,
    );
    expect(action).toMatchObject({
      kind: "build",
      pending: [[1, 2], [3]],
      aheadOfBisection: true,
    });
    // PR 4, queued after the split, does not go ahead of its halves.
    expect(action?.kind === "build" && action.members.map((p) => p.number)).toEqual([5]);
  });

  test("after a priority batch went ahead of a split, the split's next half goes first", () => {
    const action = nextBatch(
      [pull(1), pull(2), pull(3), pull(5, { priority: true, queuedAt: NOW })],
      [[1, 2], [3]],
      NOW,
      DEFAULT_SETTINGS,
      [],
      true,
    );
    expect(action).toMatchObject({ kind: "build", pending: [[3]] });
    expect(action).not.toHaveProperty("aheadOfBisection");
    expect(action?.kind === "build" && action.members.map((p) => p.number)).toEqual([1, 2]);
  });

  test("a failed filled batch tests its priority PRs alone first, then lands them, and halves the fill", () => {
    const failure = { runs: [run({ conclusion: "failure", attempt: 2 })] };
    const pulls = [pull(1), pull(2), pull(3), pull(5, { priority: true })];
    const actions = decide(observe(pulls, [batch([5, 1, 2, 3], failure)]));
    expect(actions[0]).toMatchObject({
      kind: "abandon",
      reason: "its CI failed",
    });
    // The fill most likely broke the batch, so it is split now, not retested whole.
    expect(actions[1]).toMatchObject({ kind: "build", pending: [[1, 2], [3]] });
    expect(actions[1]?.kind === "build" && actions[1].members.map((p) => p.number)).toEqual([5]);
    // The priority PR lands one round after the failure; the fill's halves follow.
    const passed = batch([5], { runs: [run()] }, [[1, 2], [3]]);
    const next = decide(observe(pulls, [passed]));
    expect(next[0]).toMatchObject({ kind: "land" });
    expect(next[1]).toMatchObject({ kind: "build", pending: [[3]] });
    expect(next[1]?.kind === "build" && next[1].members.map((p) => p.number)).toEqual([1, 2]);
  });

  test("a fill smaller than the priority group of a failed batch stays whole", () => {
    const urgent = { priority: true };
    const failed = batch([5, 6, 7, 1, 2], {
      runs: [run({ conclusion: "failure", attempt: 2 })],
    });
    const pulls = [pull(1), pull(2), pull(5, urgent), pull(6, urgent), pull(7, urgent)];
    const actions = decide(observe(pulls, [failed]));
    expect(actions[1]).toMatchObject({ kind: "build", pending: [[1, 2]] });
    expect(actions[1]?.kind === "build" && actions[1].members.map((p) => p.number)).toEqual([
      5, 6, 7,
    ]);
  });

  test("a failed filled batch ahead of a bisection queues all its halves behind the older half", () => {
    const failed = batch([5, 1, 2, 3, 4], { runs: [run({ conclusion: "failure", attempt: 2 })] }, [
      [8, 9],
    ]);
    failed.manifest.aheadOfBisection = true;
    const pulls = [1, 2, 3, 4, 8, 9].map((n) => pull(n)).concat(pull(5, { priority: true }));
    const actions = decide(observe(pulls, [failed]));
    // The older half goes first; the failed batch's halves wait behind it,
    // its priority PR first.
    expect(actions[1]).toMatchObject({
      kind: "build",
      pending: [[5], [1, 2], [3, 4]],
    });
    expect(actions[1]?.kind === "build" && actions[1].members.map((p) => p.number)).toEqual([8, 9]);
    // Its blame is its own halves', not the older half's.
    expect(actions[1]).not.toHaveProperty("blame");
    // Once the older half lands, the priority PR goes next, then the fill halves.
    const passed = batch([8, 9], { runs: [run()] }, [[5], [1, 2], [3, 4]]);
    const next = decide(observe(pulls, [passed]));
    expect(next[0]).toMatchObject({ kind: "land" });
    expect(next[1]).toMatchObject({
      kind: "build",
      pending: [
        [1, 2],
        [3, 4],
      ],
    });
    expect(next[1]?.kind === "build" && next[1].members.map((p) => p.number)).toEqual([5]);
  });

  test("a fill as large as the priority group is halved; a single fill PR stays alone", () => {
    const urgent = { priority: true };
    const failure = { runs: [run({ conclusion: "failure", attempt: 2 })] };
    const even = decide(
      observe([pull(1), pull(2), pull(5, urgent), pull(6, urgent)], [batch([5, 6, 1, 2], failure)]),
    );
    expect(even[1]).toMatchObject({ kind: "build", pending: [[1], [2]] });
    expect(even[1]?.kind === "build" && even[1].members.map((p) => p.number)).toEqual([5, 6]);
    const single = decide(observe([pull(1), pull(5, urgent)], [batch([5, 1], failure)]));
    expect(single[1]).toMatchObject({ kind: "build", pending: [[1]] });
    expect(single[1]?.kind === "build" && single[1].members.map((p) => p.number)).toEqual([5]);
  });

  test("the fill halves of a failed batch carry what it blamed", () => {
    const failed = batch([5, 1, 2, 3], {
      runs: [run({ conclusion: "failure", attempt: 2, failedJobs: ["Unit tests (shard 1/12)"] })],
    });
    const pulls = [pull(1), pull(2), pull(3), pull(5, { priority: true })];
    const actions = decide(observe(pulls, [failed]));
    expect(actions[1]).toMatchObject({
      kind: "build",
      pending: [[1, 2], [3]],
      blame: ["Unit tests (shard 1/12)"],
    });
  });

  test("more priority PRs than half a failed batch are still tested together first", () => {
    const urgent = { priority: true };
    const failed = batch([5, 6, 7, 1], {
      runs: [run({ conclusion: "failure", attempt: 2 })],
    });
    const pulls = [pull(1), pull(5, urgent), pull(6, urgent), pull(7, urgent)];
    const actions = decide(observe(pulls, [failed]));
    expect(actions[1]).toMatchObject({ kind: "build", pending: [[1]] });
    expect(actions[1]?.kind === "build" && actions[1].members.map((p) => p.number)).toEqual([
      5, 6, 7,
    ]);
  });

  test("a broken priority PR in a filled batch is ejected without bisecting the fill", () => {
    const failure = { runs: [run({ conclusion: "failure", attempt: 2 })] };
    const pulls = [pull(1), pull(2), pull(5, { priority: true })];
    const alone = batch([5], failure, [[1, 2]]);
    const actions = decide(observe(pulls, [alone]));
    expect(actions[1]).toMatchObject({ kind: "eject", number: 5 });
    expect(actions[2]).toMatchObject({ kind: "build", pending: [] });
    expect(actions[2]?.kind === "build" && actions[2].members.map((p) => p.number)).toEqual([1, 2]);
  });

  test("continues a bisection before new PRs", () => {
    const action = nextBatch(
      [pull(1), pull(2), pull(3), pull(4)],
      [[3], [4]],
      NOW,
      DEFAULT_SETTINGS,
    );
    expect(action).toMatchObject({ kind: "build", pending: [[4]] });
    expect(action?.kind === "build" && action.members.map((p) => p.number)).toEqual([3]);
  });

  test("a CI change outside a failed batch's halves takes turns with them", () => {
    const pulls = [pull(1), pull(2), pull(3), pull(9, { controlPlane: true, queuedAt: NOW })];
    // The bisection just had its turn: the CI change goes ahead of the next half, alone.
    const ahead = nextBatch(pulls, [[1, 2], [3]], NOW, DEFAULT_SETTINGS, [
      "Unit tests (shard 1/12)",
    ]);
    expect(ahead).toMatchObject({
      kind: "build",
      pending: [[1, 2], [3]],
      aheadOfBisection: true,
      blame: ["Unit tests (shard 1/12)"],
    });
    expect(ahead?.kind === "build" && ahead.members.map((p) => p.number)).toEqual([9]);
    // After it, the half goes next.
    const half = nextBatch(pulls, [[1, 2], [3]], NOW, DEFAULT_SETTINGS, [], true);
    expect(half).toMatchObject({ kind: "build", pending: [[3]] });
    expect(half?.kind === "build" && half.members.map((p) => p.number)).toEqual([1, 2]);
    // A waiting priority PR still goes first.
    const urgent = nextBatch(
      [...pulls, pull(5, { priority: true, queuedAt: NOW })],
      [[1, 2], [3]],
      NOW,
      DEFAULT_SETTINGS,
    );
    expect(urgent?.kind === "build" && urgent.members.map((p) => p.number)).toEqual([5]);
  });

  test("the turn a CI change took goes back to the bisection, whether it landed or failed", () => {
    const pulls = [pull(1), pull(2), pull(3), pull(9, { controlPlane: true })];
    const bisected = ["Unit tests (shard 1/12)"];
    const ran = (extra: Partial<Batch>) => {
      const b = batch([9], extra, [[1, 2], [3]]);
      b.manifest.aheadOfBisection = true;
      b.manifest.blame = bisected;
      return b;
    };
    // Either way the next half keeps what the bisection blamed, and only that.
    const landed = decide(observe(pulls, [ran({ runs: [run()] })]));
    expect(landed[0]).toMatchObject({ kind: "land" });
    expect(landed[1]).toMatchObject({ kind: "build", blame: bisected });
    expect(landed[1]?.kind === "build" && landed[1].members.map((p) => p.number)).toEqual([1, 2]);
    const failed = decide(
      observe(pulls, [
        ran({ runs: [run({ conclusion: "failure", attempt: 2, failedJobs: ["Lint"] })] }),
      ]),
    );
    expect(failed[1]).toMatchObject({ kind: "eject", number: 9 });
    expect(failed[2]).toMatchObject({ kind: "build", blame: bisected });
    expect(failed[2]?.kind === "build" && failed[2].members.map((p) => p.number)).toEqual([1, 2]);
  });

  test("a priority PR ejected ahead of a bisection does not blame its jobs on the halves", () => {
    const pulls = [pull(1), pull(2), pull(3), pull(5, { priority: true })];
    const failed = batch(
      [5],
      { runs: [run({ conclusion: "failure", attempt: 2, failedJobs: ["Lint"] })] },
      [[1, 2], [3]],
    );
    failed.manifest.aheadOfBisection = true;
    const actions = decide(observe(pulls, [failed]));
    expect(actions[1]).toMatchObject({ kind: "eject", number: 5 });
    expect(actions[2]).not.toHaveProperty("blame");
    expect(actions[2]?.kind === "build" && actions[2].members.map((p) => p.number)).toEqual([1, 2]);
  });

  test("a retested group runs its CI change alone first and keeps the rest together", () => {
    const pulls = [pull(1), pull(2), pull(3, { controlPlane: true }), pull(4)];
    const first = nextBatch(pulls, [[1, 2, 3, 4]], NOW, DEFAULT_SETTINGS);
    expect(first).toMatchObject({ kind: "build", pending: [[1, 2, 4]] });
    expect(first?.kind === "build" && first.members.map((p) => p.number)).toEqual([3]);
    const rest = nextBatch(
      pulls.filter((p) => p.number !== 3),
      [[1, 2, 4]],
      NOW,
      DEFAULT_SETTINGS,
    );
    expect(rest?.kind === "build" && rest.members.map((p) => p.number)).toEqual([1, 2, 4]);
  });

  test("a group larger than a batch keeps the PRs it cannot fit next in line", () => {
    const pulls = [1, 2, 3, 4, 5, 6].map((n) => pull(n));
    const settings = { ...DEFAULT_SETTINGS, maxBatch: 4 };
    const first = nextBatch(pulls, [[1, 2, 3, 4, 5], [6]], NOW, settings, ["Lint"]);
    expect(first).toMatchObject({ kind: "build", pending: [[5], [6]], blame: ["Lint"] });
    expect(first?.kind === "build" && first.members.map((p) => p.number)).toEqual([1, 2, 3, 4]);
    // Once those land, the PR that did not fit is tested before the next half.
    const next = nextBatch(
      pulls.filter((p) => p.number > 4),
      [[5], [6]],
      NOW,
      settings,
    );
    expect(next).toMatchObject({ kind: "build", pending: [[6]] });
    expect(next?.kind === "build" && next.members.map((p) => p.number)).toEqual([5]);
  });

  test("keeps PRs that add the same numbered file out of one batch", () => {
    const slot = "packages/db/drizzle/1072";
    const action = nextBatch(
      [pull(1, { slots: [slot] }), pull(2, { slots: [slot] }), pull(3)],
      [],
      NOW,
      DEFAULT_SETTINGS,
    );
    expect(action?.kind === "build" && action.members.map((p) => p.number)).toEqual([1, 3]);
  });
});

describe("decide", () => {
  test("ejects PRs that cannot land as they are", () => {
    const actions = decide(observe([pull(1, { conflict: "its PR CI failed." }), pull(2)]));
    expect(actions[0]).toMatchObject({
      kind: "eject",
      number: 1,
      reason: "its PR CI failed.",
    });
    expect(actions[1]?.kind === "build" && actions[1].members.map((p) => p.number)).toEqual([2]);
  });

  test("skips PRs that conflict with main, keeping them queued, and tells each head once", () => {
    const reason = "it conflicts with main in `a.ts`";
    const actions = decide(
      observe([
        pull(1, { parked: { reason, noted: false } }),
        pull(2, { parked: { reason, noted: true } }),
        pull(3),
      ]),
    );
    expect(actions.map((a) => a.kind)).toEqual(["park", "build"]);
    expect(actions[0]).toEqual({ kind: "park", number: 1, headSha: sha(1), reason });
    expect(actions[1]?.kind === "build" && actions[1].members.map((p) => p.number)).toEqual([3]);

    // A member of the running batch that now conflicts is rebuilt out of it.
    const running = decide(
      observe([pull(1), pull(2, { parked: { reason, noted: false } })], [batch([1, 2])]),
    );
    expect(running.map((a) => a.kind)).toEqual(["park", "abandon", "build"]);
    expect(running[1]).toMatchObject({ reason: "#2 conflicts with main", changed: 2 });
    expect(running[2]?.kind === "build" && running[2].members.map((p) => p.number)).toEqual([1]);
  });

  test("moves a migration main took the number of, and batches the PR only after that", () => {
    const moving = ["packages/db/drizzle/1071_usage_residency.sql"];
    const actions = decide(observe([pull(1, { renumber: moving }), pull(2)]));
    expect(actions[0]).toEqual({ kind: "renumber", number: 1, paths: moving });
    expect(actions[1]?.kind === "build" && actions[1].members.map((p) => p.number)).toEqual([2]);
  });

  test("regenerates a conflicting PR before it can be batched, even a priority one", () => {
    const actions = decide(observe([pull(1, { regenerate: true, priority: true }), pull(2)]));
    expect(actions[0]).toEqual({ kind: "regenerate", number: 1 });
    expect(actions[1]?.kind === "build" && actions[1].members.map((p) => p.number)).toEqual([2]);
  });

  test("lands a passed batch and starts the next one", () => {
    const actions = decide(observe([pull(1), pull(2), pull(3)], [batch([1, 2])]));
    expect(actions.map((a) => a.kind)).toEqual(["land", "build"]);
    expect(actions[1]?.kind === "build" && actions[1].members.map((p) => p.number)).toEqual([3]);
  });

  test("leaves a running batch alone, or builds the next batch on it", () => {
    const running = batch([1], {
      runs: [run({ status: "in_progress", conclusion: null })],
    });
    expect(decide(observe([pull(1), pull(2)], [running]), ONE_AT_A_TIME)).toEqual([]);
    const actions = decide(observe([pull(1), pull(2)], [running]));
    expect(actions).toMatchObject([{ kind: "build", pending: [], stackedOn: running }]);
    expect(actions[0]?.kind === "build" && actions[0].members.map((p) => p.number)).toEqual([2]);
  });

  test("splits a failed batch and tests the first half next", () => {
    const failed = batch([1, 2, 3], {
      runs: [run({ conclusion: "failure", attempt: 2 })],
    });
    const actions = decide(observe([pull(1), pull(2), pull(3)], [failed]));
    expect(actions[0]).toMatchObject({
      kind: "abandon",
      reason: "its CI failed",
    });
    expect(actions[1]).toMatchObject({ kind: "build", pending: [[3]] });
    expect(actions[1]?.kind === "build" && actions[1].members.map((p) => p.number)).toEqual([1, 2]);
  });

  test("splits a failed batch of priority PRs instead of building it again whole", () => {
    const urgent = { priority: true };
    const failed = batch([1, 2, 3, 4], {
      runs: [run({ conclusion: "failure", attempt: 2 })],
    });
    const pulls = [pull(1, urgent), pull(2, urgent), pull(3, urgent), pull(4, urgent)];
    const actions = decide(observe(pulls, [failed]));
    expect(actions[0]).toMatchObject({
      kind: "abandon",
      reason: "its CI failed",
    });
    expect(actions[1]).toMatchObject({ kind: "build", pending: [[3, 4]] });
    expect(actions[1]?.kind === "build" && actions[1].members.map((p) => p.number)).toEqual([1, 2]);
  });

  test("a half whose PRs all left the queue no longer keeps priority batches unfilled", () => {
    // PR 9 was split out of a failed batch and then left the queue.
    const pulls = [pull(1), pull(2), pull(5, { priority: true })];
    const action = nextBatch(pulls, [[9]], NOW, DEFAULT_SETTINGS);
    expect(action).toMatchObject({ kind: "build", pending: [] });
    expect(action?.kind === "build" && action.members.map((p) => p.number)).toEqual([5, 1, 2]);

    // A half keeps only its PRs that are still ready.
    const conflicting = pull(3, { conflict: "conflict" });
    const kept = nextBatch([pull(1), pull(4), conflicting], [[3, 4]], NOW, DEFAULT_SETTINGS);
    expect(kept).toMatchObject({ kind: "build", pending: [] });
    expect(kept?.kind === "build" && kept.members.map((p) => p.number)).toEqual([4]);
  });

  test("a new priority PR goes before the halves of a failed priority batch", () => {
    const urgent = { priority: true };
    const failed = batch([1, 2, 3, 4], {
      runs: [run({ conclusion: "failure", attempt: 2 })],
    });
    // Queued after the batch's members, and a CI change, so it runs alone.
    const fix = pull(5, { priority: true, controlPlane: true, queuedAt: NOW });
    const pulls = [pull(1, urgent), pull(2, urgent), pull(3, urgent), pull(4, urgent), fix];
    const actions = decide(observe(pulls, [failed]));
    expect(actions[1]).toMatchObject({
      kind: "build",
      pending: [
        [1, 2],
        [3, 4],
      ],
    });
    expect(actions[1]?.kind === "build" && actions[1].members.map((p) => p.number)).toEqual([5]);
  });

  test("priority batches and a bisection take turns while priority PRs keep arriving", () => {
    const urgent = (n: number) => pull(n, { priority: true, queuedAt: NOW });
    // A priority batch went ahead of the split [[1, 2], [3]] and passed.
    const ahead = batch([5], {}, [[1, 2], [3]]);
    ahead.manifest.aheadOfBisection = true;
    const turn = decide(observe([pull(1), pull(2), pull(3), urgent(5), urgent(6)], [ahead]));
    expect(turn.map((a) => a.kind)).toEqual(["land", "build"]);
    expect(turn[1]).toMatchObject({ kind: "build", pending: [[3]] });
    expect(turn[1]?.kind === "build" && turn[1].members.map((p) => p.number)).toEqual([1, 2]);

    // That half passed: the waiting priority PR goes next, ahead of [3] again.
    const half = batch([1, 2], {}, [[3]]);
    const back = decide(observe([pull(1), pull(2), pull(3), urgent(6)], [half]));
    expect(back[1]).toMatchObject({ kind: "build", pending: [[3]], aheadOfBisection: true });
    expect(back[1]?.kind === "build" && back[1].members.map((p) => p.number)).toEqual([6]);

    // A failed priority batch ahead of the split also hands the turn back.
    const failedAhead = batch([5], { runs: [run({ conclusion: "failure", attempt: 2 })] }, [[3]]);
    failedAhead.manifest.aheadOfBisection = true;
    const afterFailure = decide(observe([pull(3), urgent(5), urgent(6)], [failedAhead]));
    expect(afterFailure.map((a) => a.kind)).toEqual(["abandon", "eject", "build"]);
    expect(
      afterFailure[2]?.kind === "build" && afterFailure[2].members.map((p) => p.number),
    ).toEqual([3]);

    // With no split in progress, a priority batch is not marked.
    const plain = nextBatch([pull(1), urgent(6)], [], NOW, DEFAULT_SETTINGS, [], true);
    expect(plain).not.toHaveProperty("aheadOfBisection");
    expect(plain?.kind === "build" && plain.members.map((p) => p.number)).toEqual([6, 1]);
  });

  test("a failed batch that went ahead of a bisection queues its halves behind the older halves", () => {
    const urgent = (n: number) => pull(n, { priority: true });
    // The older half [1, 2] holds a priority PR too, so only queue order decides.
    const older = [1, 2];
    const failedAhead = batch(
      [5, 6, 7, 8],
      { runs: [run({ conclusion: "failure", attempt: 2 })] },
      [older, [3]],
    );
    failedAhead.manifest.aheadOfBisection = true;
    const pulls = [urgent(1), pull(2), pull(3), urgent(5), urgent(6), urgent(7), urgent(8)];
    const actions = decide(observe(pulls, [failedAhead]));
    expect(actions.map((a) => a.kind)).toEqual(["abandon", "build"]);
    expect(actions[1]).toMatchObject({
      kind: "build",
      pending: [[3], [5, 6], [7, 8]],
    });
    expect(actions[1]).not.toHaveProperty("blame");
    expect(actions[1]?.kind === "build" && actions[1].members.map((p) => p.number)).toEqual(older);
  });

  test("halves run in the order they were queued, also one holding a priority PR", () => {
    const pulls = [pull(1), pull(2), pull(3, { priority: true }), pull(4), pull(5)];
    const pending = [[1], [2, 3], [4], [5]];
    const first = nextBatch(pulls, pending, NOW, DEFAULT_SETTINGS, [], true);
    expect(first).toMatchObject({ kind: "build", pending: [[2, 3], [4], [5]] });
    expect(first?.kind === "build" && first.members.map((p) => p.number)).toEqual([1]);
  });

  test("a Version PR built ahead of a bisection hands the next turn to its oldest half", () => {
    const pulls = [pull(1), pull(2), pull(3), pull(5, { priority: true })];
    // It landed, or failed and was ejected: either way the half goes next.
    for (const runs of [[run()], [run({ conclusion: "failure", attempt: 2 })]]) {
      const release = batch([9], { runs }, [[1, 2], [3]]);
      release.manifest.members[0]!.version = true;
      const actions = decide(observe([...pulls, pull(9, { version: true })], [release]));
      const next = actions.at(-1);
      expect(next).toMatchObject({ kind: "build", pending: [[3]] });
      expect(next).not.toHaveProperty("aheadOfBisection");
      expect(next?.kind === "build" && next.members.map((p) => p.number)).toEqual([1, 2]);
    }
  });

  test("an interrupted batch that went ahead of a bisection does not become one of its halves", () => {
    const older = [[1, 2], [3]];
    const ahead = batch([5, 6, 7], {}, older);
    ahead.manifest.aheadOfBisection = true;
    const pulls = [
      pull(1),
      pull(2),
      pull(3),
      pull(5, { priority: true }),
      pull(6, { priority: true, headSha: sha(606), greenAt: null }),
      pull(7, { priority: true }),
    ];
    const actions = decide(observe(pulls, [ahead]));
    expect(actions[0]).toMatchObject({ kind: "abandon", reason: "#6 has a new head" });
    // Its priority PRs are rebuilt ahead as before, and the halves keep their place.
    expect(actions[1]).toMatchObject({ kind: "build", pending: older, aheadOfBisection: true });
    expect(actions[1]?.kind === "build" && actions[1].members.map((p) => p.number)).toEqual([5, 7]);

    // An interrupted half is still tested again first.
    const half = batch([1, 2], {}, [[3]]);
    const again = decide(
      observe([pull(1, { headSha: sha(101), greenAt: null }), pull(2), pull(3)], [half]),
    );
    expect(again[1]).toMatchObject({ kind: "build", pending: [[3]] });
    expect(again[1]?.kind === "build" && again[1].members.map((p) => p.number)).toEqual([2]);
  });

  test("ejects a PR that fails alone, keeping the rest of the bisection", () => {
    const failed = batch([3], { runs: [run({ conclusion: "failure", attempt: 2 })] }, [[4]]);
    const actions = decide(observe([pull(3), pull(4), pull(5)], [failed]));
    expect(actions.map((a) => a.kind)).toEqual(["abandon", "eject", "build"]);
    expect(actions[1]).toMatchObject({ number: 3 });
    expect(actions[2]?.kind === "build" && actions[2].members.map((p) => p.number)).toEqual([4]);
  });

  test("once a bisection ejects what broke it, its other groups are retested together", () => {
    const pulls = [3, 4, 5, 6, 7, 8, 9].map((n) => pull(n, { priority: n === 7 }));
    const failed = batch(
      [3],
      { runs: [run({ conclusion: "failure", attempt: 2, failedJobs: ["A"] })] },
      [[4, 5], [6], [7, 8]],
    );
    failed.manifest.blame = ["A"];
    const actions = decide(observe(pulls, [failed]));
    expect(actions.map((a) => a.kind)).toEqual(["abandon", "eject", "build"]);
    expect(actions[1]).toMatchObject({ number: 3 });
    // One batch instead of three rounds, the priority PR's group first; it is
    // a fresh batch, so it gets its own retry instead of the old blame.
    expect(actions[2]).toMatchObject({ kind: "build", pending: [] });
    expect(actions[2]).not.toHaveProperty("blame");
    expect(actions[2]?.kind === "build" && actions[2].members.map((p) => p.number)).toEqual([
      7, 8, 4, 5, 6,
    ]);

    // More than a batch holds: the first maxBatch PRs go now, the rest next.
    const small = { ...DEFAULT_SETTINGS, maxBatch: 2 };
    const capped = decide(observe(pulls, [failed]), small);
    expect(capped[2]).toMatchObject({ kind: "build", pending: [[4, 5, 6]] });
    expect(capped[2]?.kind === "build" && capped[2].members.map((p) => p.number)).toEqual([7, 8]);

    // A PR ejected ahead of a bisection learned nothing about its groups.
    const ahead = batch(
      [9],
      { runs: [run({ conclusion: "failure", attempt: 2, failedJobs: ["B"] })] },
      [[4, 5], [6], [7, 8]],
    );
    ahead.manifest.aheadOfBisection = true;
    const kept = decide(observe(pulls, [ahead]));
    expect(kept[1]).toMatchObject({ kind: "eject", number: 9 });
    expect(kept[2]).toMatchObject({ kind: "build", pending: [[6], [7, 8]] });
    expect(kept[2]?.kind === "build" && kept[2].members.map((p) => p.number)).toEqual([4, 5]);

    // Nor did a Version PR built alone in between.
    const release = batch(
      [9],
      { runs: [run({ conclusion: "failure", attempt: 2, failedJobs: ["B"] })] },
      [[4, 5], [6], [7, 8]],
    );
    release.manifest.members[0]!.version = true;
    const held = decide(observe(pulls, [release]));
    expect(held[1]).toMatchObject({ kind: "eject", number: 9 });
    expect(held[2]).toMatchObject({ kind: "build", pending: [[6], [7, 8]] });

    // Two PRs adding the same migration number still never share a batch.
    const clash = [3, 4, 5, 6].map((n) =>
      pull(n, { slots: n === 4 || n === 6 ? ["packages/db/migrations/0042"] : [] }),
    );
    const split = batch([3], { runs: [run({ conclusion: "failure", attempt: 2 })] }, [[4, 5], [6]]);
    const apart = decide(observe(clash, [split]));
    expect(apart[2]).toMatchObject({ kind: "build", pending: [[6]] });
    expect(apart[2]?.kind === "build" && apart[2].members.map((p) => p.number)).toEqual([4, 5]);
  });

  test("a bisection carries what it blamed to its own groups only, and drops it when it ends", () => {
    const failure = (jobs: string[]) =>
      run({ conclusion: "failure", attempt: 2, failedJobs: jobs });
    const failed = batch([1, 2, 3, 4], { runs: [failure(["B", "A"])] });
    const split = decide(
      observe(
        [1, 2, 3, 4].map((n) => pull(n)),
        [failed],
      ),
    );
    expect(split.at(-1)).toMatchObject({
      kind: "build",
      pending: [[3, 4]],
      blame: ["A", "B"],
    });

    // A later group adds what it failed in after its retry.
    const half = batch([1, 2], { runs: [failure(["C"])] }, [[3, 4]]);
    half.manifest.blame = ["A", "B"];
    const deeper = decide(
      observe(
        [1, 2, 3, 4].map((n) => pull(n)),
        [half],
      ),
    );
    expect(deeper.at(-1)).toMatchObject({
      kind: "build",
      blame: ["A", "B", "C"],
    });

    // A passing group hands it to the next group; a priority PR in between drops it.
    const passed = batch([1, 2], {}, [[3, 4]]);
    passed.manifest.blame = ["A"];
    const next = decide(
      observe(
        [1, 2, 3, 4].map((n) => pull(n)),
        [passed],
      ),
    );
    expect(next.at(-1)).toMatchObject({ kind: "build", blame: ["A"] });
    const urgent = decide(
      observe([1, 2, 3, 4].map((n) => pull(n)).concat(pull(5, { priority: true })), [passed]),
    );
    expect(urgent.map((a) => a.kind)).toEqual(["land", "build"]);
    expect(urgent.at(-1)).toMatchObject({ kind: "build", pending: [[3, 4]] });
    expect(urgent.at(-1)).not.toHaveProperty("blame");

    // Once the bisection is done, the next batch starts with nothing blamed.
    const last = batch([4], {}, []);
    last.manifest.blame = ["A"];
    const fresh = decide(observe([pull(4), pull(5)], [last]));
    expect(fresh.at(-1)).toMatchObject({ kind: "build" });
    expect(fresh.at(-1)).not.toHaveProperty("blame");
  });

  test("retries failed jobs instead of judging", () => {
    const flaky = batch([1], { runs: [run({ conclusion: "failure" })] });
    expect(decide(observe([pull(1)], [flaky])).map((a) => a.kind)).toEqual(["retry"]);
  });

  test("rebuilds when main moved or a member changed", () => {
    const moved = decide({
      ...observe([pull(1)], [batch([1])]),
      mainSha: sha(0xb),
    });
    expect(moved[0]).toMatchObject({
      kind: "abandon",
      reason: "main moved since the batch was built",
    });
    expect(moved[1]?.kind).toBe("build");
    expect(moved[0]).not.toHaveProperty("changed");
    const changed = decide(observe([pull(1, { headSha: sha(77) })], [batch([1])]));
    expect(changed[0]).toMatchObject({
      kind: "abandon",
      reason: "#1 has a new head",
      changed: 1,
    });
    const sameTree = decide(
      observe([pull(1, { headSha: sha(77) })], [batch([1], { sameTree: { 1: sha(77) } })]),
    );
    expect(sameTree.some((a) => a.kind === "abandon")).toBe(false);
    const left = decide(observe([pull(2)], [batch([1, 2])]));
    expect(left[0]).toMatchObject({
      kind: "abandon",
      reason: "#1 left the queue",
      changed: 1,
    });
    // The rest is rebuilt at once, without waiting for the batching window.
    expect(left[1]?.kind === "build" && left[1].members.map((p) => p.number)).toEqual([2]);
  });

  test("a batch that lost a PR is built again at once, ahead of a waiting CI change", () => {
    // As when a 28-PR batch lost one member and the other 27, two of them
    // with priority, had to wait for a CI change tested alone.
    const waiting = pull(9, { controlPlane: true, queuedAt: NOW - 60 * MINUTE });
    const rest = [pull(2), pull(3, { priority: true }), pull(4)];
    const running = () => batch([3, 1, 2, 4], { runs: [run({ status: "in_progress" })] });
    const members = (action?: Action) =>
      action?.kind === "build" ? action.members.map((p) => p.number) : action;
    for (const [changed, reason] of [
      [[], "#1 left the queue"],
      [[pull(1, { headSha: sha(77), greenAt: null })], "#1 has a new head"],
      [[pull(1, { parked: { reason: "x", noted: true } })], "#1 conflicts with main"],
    ] as const) {
      const actions = decide(observe([...changed, waiting, ...rest], [running()]));
      expect(actions[0]).toMatchObject({ kind: "abandon", reason, changed: 1 });
      expect(actions[1]).toMatchObject({ kind: "build", pending: [], restarted: true });
      expect(actions[1]).not.toHaveProperty("aheadOfBisection");
      expect(members(actions[1])).toEqual([3, 2, 4]);
    }
    // A priority PR queued meanwhile doesn't cancel that either; it is built on
    // it as on any running batch.
    const urgent = pull(5, { priority: true });
    expect(members(decide(observe([waiting, urgent, ...rest], [running()]))[1])).toEqual([3, 2, 4]);
  });

  test("a batch restarted again lets a waiting CI change or priority PR go first", () => {
    const members = (action?: Action) =>
      action?.kind === "build" ? action.members.map((p) => p.number) : action;
    const again = batch([1, 2, 3], { runs: [run({ status: "in_progress" })] });
    again.manifest.restarted = true;
    const ciChange = pull(9, { controlPlane: true });
    // PR 1 left: the second time in a row, so the CI change has its turn.
    const turn = decide(observe([pull(2), pull(3), ciChange], [again]));
    expect(members(turn[1])).toEqual([9]);
    expect(turn[1]).toMatchObject({ pending: [[2, 3]], aheadOfBisection: true });
    expect(turn[1]).not.toHaveProperty("restarted");
    expect(
      members(
        decide(observe([pull(2), pull(3), ciChange, pull(5, { priority: true })], [again]))[1],
      ),
    ).toEqual([5]);
    // Then the rest goes next, as after any CI change ahead of waiting groups.
    const alone = batch([9], { runs: [run()] }, [[2, 3]]);
    alone.manifest.aheadOfBisection = true;
    const back = decide(observe([pull(2), pull(3), ciChange], [alone]));
    expect(back[0]).toMatchObject({ kind: "land" });
    expect(members(back[1])).toEqual([2, 3]);
    // With nothing waiting, the rest is built again at once every time.
    expect(members(decide(observe([pull(2), pull(3)], [again]))[1])).toEqual([2, 3]);
  });

  test("a bisection that lost a PR still takes turns with a CI change", () => {
    const ciChange = pull(9, { controlPlane: true });
    const pulls = [pull(2), pull(3), pull(4), ciChange];
    const half = batch([1, 2], { runs: [run({ status: "in_progress" })] }, [[3, 4]]);
    const last = batch([1, 2], { runs: [run({ status: "in_progress" })] });
    last.manifest.blame = ["Unit tests (shard 1/12)"];
    for (const running of [half, last]) {
      const actions = decide(observe(pulls, [running]));
      expect(actions[0]).toMatchObject({ kind: "abandon", changed: 1 });
      expect(actions[1]).toMatchObject({ kind: "build", aheadOfBisection: true });
      expect(actions[1]?.kind === "build" && actions[1].members.map((p) => p.number)).toEqual([9]);
    }
  });

  test("a ready priority PR waits for the running batch, then goes next, filled", () => {
    const running = batch([1], {
      runs: [run({ status: "in_progress", conclusion: null })],
    });
    const waiting = decide(
      observe([pull(1), pull(2, { priority: true })], [running]),
      ONE_AT_A_TIME,
    );
    expect(waiting).toEqual([]);
    const passed = batch([1], {
      runs: [run({ status: "completed", conclusion: "success" })],
    });
    const actions = decide(observe([pull(1), pull(2, { priority: true }), pull(3)], [passed]));
    expect(actions[0]).toMatchObject({ kind: "land" });
    expect(actions[1]?.kind === "build" && actions[1].members.map((p) => p.number)).toEqual([2, 3]);
  });

  test("keeps only the newest batch", () => {
    const older = batch([1], {
      createdAt: NOW - 20 * MINUTE,
      branch: "batch/old",
    });
    const newer = batch([1], {
      runs: [run({ status: "in_progress", conclusion: null })],
    });
    const actions = decide(observe([pull(1)], [older, newer]));
    expect(actions).toEqual([
      {
        kind: "abandon",
        batch: older,
        reason: "only one batch runs at a time, and one built on it",
      },
    ]);
  });
});

describe("a batch built on the running batch", () => {
  const running = (numbers: number[], extra: Partial<Batch> = {}) =>
    batch(numbers, {
      createdAt: NOW - 20 * MINUTE,
      runs: [run({ status: "in_progress", conclusion: null })],
      ...extra,
    });
  /** A batch built on `parent`'s candidate, adding `numbers`. */
  function on(parent: Batch, numbers: number[], extra: Partial<Batch> = {}): Batch {
    const own = batch(numbers).manifest.members;
    const manifest: Manifest = {
      schemaVersion: 2,
      id: "fedcba987654",
      base: parent.manifest.base,
      members: [...ownMembers(parent.manifest), ...own],
      pending: [],
      stackedOn: { id: parent.manifest.id, count: ownMembers(parent.manifest).length },
    };
    return {
      branch: `batch/${manifest.id}`,
      tip: sha(998),
      manifest,
      createdAt: NOW - 10 * MINUTE,
      runs: [run({ status: "in_progress", conclusion: null })],
      ...extra,
    };
  }
  const members = (action: Action | undefined) =>
    action?.kind === "build" ? action.members.map((p) => p.number) : null;

  test("only an ordinary batch is built on, with what would go next anyway", () => {
    const pulls = [1, 2, 3].map((n) => pull(n));
    const front = running([1]);
    expect(members(decide(observe(pulls, [front]))[0])).toEqual([2, 3]);

    // Not a bisection's group, a batch ahead of one or a blamed one.
    for (const change of [
      (m: Manifest) => (m.pending = [[4]]),
      (m: Manifest) => (m.aheadOfBisection = true),
      (m: Manifest) => (m.blame = ["A"]),
    ]) {
      const other = running([1]);
      change(other.manifest);
      expect(decide(observe(pulls, [other]))).toEqual([]);
    }
    // Not a CI change, nor before a CI change or a Version PR next in line.
    expect(decide(observe([pull(1, { controlPlane: true }), pull(2)], [running([1])]))).toEqual([]);
    expect(
      decide(observe([pull(1), pull(2, { controlPlane: true }), pull(3)], [running([1])])),
    ).toEqual([]);
    expect(decide(observe([pull(1), pull(2, { version: true })], [running([1])]))).toEqual([]);
    // Nor a PR adding a number one of the running batch's PRs adds.
    const slot = ["packages/db/drizzle/42"];
    const clash = [pull(1, { slots: slot }), pull(2, { slots: slot }), pull(3)];
    expect(members(decide(observe(clash, [running([1])]))[0])).toEqual([3]);
    // It waits for the batching window like any batch.
    const fresh = [pull(1), pull(2, { greenAt: NOW - MINUTE })];
    expect(decide(observe(fresh, [running([1])]))).toEqual([
      { kind: "wait", until: NOW - MINUTE + DEFAULT_SETTINGS.windowMs },
    ]);
  });

  test("it is judged only once the batch it was built on landed", () => {
    const pulls = [1, 2, 3, 4].map((n) => pull(n));
    const front = running([1]);
    const passed = on(front, [2, 3], { runs: [run()] });
    expect(decide(observe(pulls, [front, passed]))).toEqual([]);
    const failed = on(front, [2, 3], {
      runs: [run({ conclusion: "failure", attempt: 2, failedJobs: ["A"] })],
    });
    expect(decide(observe(pulls, [front, failed]))).toEqual([]);
    // Turned off, it is cancelled while the batch under it runs.
    expect(decide(observe(pulls, [front, passed]), ONE_AT_A_TIME)).toMatchObject([
      { kind: "abandon", batch: passed, reason: "only one batch runs at a time" },
    ]);
    // Its retry is not held back.
    const flaky = on(front, [2, 3], { runs: [run({ conclusion: "failure", failedJobs: ["A"] })] });
    expect(decide(observe(pulls, [front, flaky]))).toMatchObject([{ kind: "retry", batch: flaky }]);

    // The front batch lands first; nothing else is built in that round.
    const done = running([1], { runs: [run()] });
    expect(decide(observe(pulls, [done, on(done, [2, 3])]))).toMatchObject([
      { kind: "land", batch: done },
    ]);

    // Then, on main, it lands or is split as any batch.
    const landed = on(done, [2, 3], { runs: [run()], parentLanded: true });
    expect(decide(observe(pulls.slice(1), [landed]), ONE_AT_A_TIME)[0]).toMatchObject({
      kind: "land",
      batch: landed,
    });
    const broken = on(done, [2, 3], {
      runs: [run({ conclusion: "failure", attempt: 2, failedJobs: ["A"] })],
      parentLanded: true,
    });
    const split = decide(observe(pulls.slice(1), [broken]));
    expect(split[0]).toMatchObject({ kind: "abandon", reason: "its CI failed" });
    expect(split[1]).toMatchObject({ kind: "build", pending: [[3]], blame: ["A"] });
    expect(members(split[1])).toEqual([2]);
    expect(split[1]).not.toHaveProperty("stackedOn");

    // Unless main is not that batch landed as tested: it lacks that batch's PRs.
    const orphan = on(done, [2, 3], { runs: [run()], parentLanded: false });
    const dropped = decide(observe(pulls.slice(1), [orphan]));
    expect(dropped[0]).toMatchObject({
      kind: "abandon",
      reason: "the batch it was built on, `0123456789ab`, did not land as tested",
    });
    // Its PRs are tested again first, on main.
    expect(members(dropped[1])).toEqual([2, 3]);
  });

  test("it is dropped with the batch it was built on, and rebuilt when its own PR changes", () => {
    const pulls = [1, 2, 3, 4].map((n) => pull(n));
    const failing = running([1, 4], {
      runs: [run({ conclusion: "failure", attempt: 2, failedJobs: ["A"] })],
    });
    const stacked = on(failing, [2, 3]);
    const actions = decide(observe(pulls, [failing, stacked]));
    expect(actions.map((a) => a.kind)).toEqual(["abandon", "abandon", "build"]);
    expect(actions[1]).toMatchObject({
      batch: stacked,
      reason: "the batch it was built on, `0123456789ab`, failed",
    });
    expect(members(actions[2])).toEqual([1]);
    expect(actions[2]).toMatchObject({ pending: [[4]] });

    const moved = decide({
      ...observe(pulls, [running([1]), on(running([1]), [2])]),
      mainSha: sha(77),
    });
    expect(moved.map((a) => a.kind)).toEqual(["abandon", "abandon", "build"]);
    expect(moved[1]).toMatchObject({
      reason: "the batch it was built on, `0123456789ab`, was cancelled",
    });
    // No one member changed, so no one is told whose CI restarted.
    expect(moved[0]).not.toHaveProperty("alsoRestarted");

    // A front member's new head restarts the batch built on it too; the
    // comment on that PR names those PRs as well.
    const under = running([1, 4]);
    const pushed = decide(
      observe(
        [pull(1), pull(2), pull(3), pull(4, { headSha: sha(444) })],
        [under, on(under, [2, 3])],
      ),
    );
    expect(pushed[0]).toMatchObject({ batch: under, changed: 4, alsoRestarted: [2, 3] });
    expect(pushed[1]).toMatchObject({
      kind: "abandon",
      reason: expect.stringContaining("was cancelled"),
    });

    // Its own PR has a new head: it alone is rebuilt, on the same front batch.
    const front = running([1]);
    const changed = decide(
      observe([pull(1), pull(2, { headSha: sha(222) }), pull(3)], [front, on(front, [2, 3])]),
    );
    expect(changed.map((a) => a.kind)).toEqual(["abandon", "build"]);
    expect(changed[0]).toMatchObject({ reason: "#2 has a new head", changed: 2 });
    expect(changed[1]).toMatchObject({ stackedOn: front });
    expect(members(changed[1])).toEqual([2, 3]);
  });

  test("only the running batch and one built on it are kept", () => {
    const front = running([1]);
    const stacked = on(front, [2]);
    const stray = batch([3], { createdAt: NOW - 30 * MINUTE, branch: "batch/stray" });
    expect(runningBatches([stray, stacked, front])).toEqual({ front, stacked, extras: [stray] });
    expect(runningBatches([front])).toEqual({ front, extras: [] });
    // A stacked batch without its parent is the front one, to be judged alone.
    expect(runningBatches([stacked])).toEqual({ front: stacked, extras: [] });
  });
});

describe("inBatchChanges", () => {
  test("adds missing members and removes everyone else", () => {
    expect(inBatchChanges([1, 2, 3], [2, 4, 5])).toEqual({
      add: [1, 3],
      remove: [4, 5],
    });
    expect(inBatchChanges([], [7])).toEqual({ add: [], remove: [7] });
    expect(inBatchChanges([7], [7])).toEqual({ add: [], remove: [] });
  });
});

describe("manifest and titles", () => {
  test("round-trips and rejects anything malformed", () => {
    const manifest = batch([1, 2], {}, [[3]]).manifest;
    expect(parseManifest(`unrelated\n\n${renderManifest(manifest).split("\n\n")[1]}`)).toEqual(
      manifest,
    );
    expect(parseManifest(renderManifest({ ...manifest, base: "main" }))).toBeNull();
    const blamed = { ...manifest, blame: ["Typecheck and unit tests"] };
    expect(parseManifest(renderManifest(blamed))).toEqual(blamed);
    expect(
      parseManifest(renderManifest({ ...manifest, blame: [1] as unknown as string[] })),
    ).toBeNull();
    expect(
      parseManifest(renderManifest({ ...manifest, blame: "A" as unknown as string[] })),
    ).toBeNull();
    const ahead = { ...manifest, aheadOfBisection: true as const };
    expect(parseManifest(renderManifest(ahead))).toEqual(ahead);
    expect(
      parseManifest(renderManifest({ ...manifest, aheadOfBisection: false as unknown as true })),
    ).toBeNull();
    const restarted = { ...manifest, restarted: true as const };
    expect(parseManifest(renderManifest(restarted))).toEqual(restarted);
    expect(
      parseManifest(renderManifest({ ...manifest, restarted: false as unknown as true })),
    ).toBeNull();
    expect(parseManifest("Batch-Manifest: {")).toBeNull();
    expect(parseManifest("no trailer")).toBeNull();
  });

  test("squash titles carry the PR number once", () => {
    expect(squashTitle({ number: 12, title: "Fix the thing" })).toBe("Fix the thing (#12)");
    expect(squashTitle({ number: 12, title: " Fix the thing (#12) " })).toBe("Fix the thing (#12)");
  });

  test("CI and batcher changes are control-plane", () => {
    expect(isControlPlane(["packages/a/x.ts", ".github/workflows/ci.yml"])).toBe(true);
    expect(isControlPlane(["scripts/batcher/pass.ts"])).toBe(true);
    expect(isControlPlane(["packages/a/x.ts", "docs/x.md"])).toBe(false);
  });

  test("a migration number main already uses for another file is taken", () => {
    const main = numberedFiles([
      "packages/db/drizzle/1071_site_project_placements.sql",
      "packages/db/drizzle/README.md",
    ]);
    expect(main).toEqual([
      {
        slot: "packages/db/drizzle/1071",
        number: "1071",
        path: "packages/db/drizzle/1071_site_project_placements.sql",
      },
    ]);
    const taken = numberTaken(
      numberedFiles(["packages/db/drizzle/1071_usage_residency.sql", "packages/db/src/x.ts"]),
      main,
    );
    expect(taken).toBe(
      "`1071_usage_residency.sql` uses number 1071, which main already uses for `1071_site_project_placements.sql`. Merge main into the branch and move it to the next free number: `bun scripts/renumber-migration.ts 1071_usage_residency --next`.",
    );
    // The same file already on main, and a free number, are fine.
    expect(numberTaken(main, main)).toBeNull();
    expect(numberTaken(numberedFiles(["packages/db/drizzle/1072_x.sql"]), main)).toBeNull();
  });
});
