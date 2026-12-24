// Pure decisions for the merge batcher. Everything here is a function of one
// observation of GitHub, so a pass can be repeated or interrupted at any point.

export const QUEUE_LABEL = "queue-ready";
export const PRIORITY_LABEL = "queue-priority";
/** Marks the members of the running batch; the batcher keeps it in sync every pass. */
export const IN_BATCH_LABEL = "in-batch";
export const VERSION_BRANCH = "changeset-release/main";
/** Deployed history: its migrations may already have run, so they never move. */
export const PRODUCTION_BRANCH = "production";
export const BATCH_PREFIX = "batch/";
export const BUILD_PREFIX = "batch-build/";
export const CI_WORKFLOW = ".github/workflows/ci.yml";
export const MANIFEST_TRAILER = "Batch-Manifest: ";

/** Changes to CI or to the batcher itself are tested and landed alone. */
export const CONTROL_PLANE = [
  /^\.github\//,
  /^scripts\/ci\//,
  /^scripts\/batcher\//,
  // The batcher plans migration renumbering with it.
  /^scripts\/migration-ordinals\.ts$/,
];

/**
 * Directories whose files carry a number that must be unique, such as database
 * migrations. Two changes that add the same number merge cleanly in Git but
 * fail CI together, so the batcher compares numbers before it tests anything. A
 * directory with `renumber` has files the batcher moves to a free number itself.
 */
export const NUMBERED_FILES: {
  directory: string;
  pattern: RegExp;
  fix: (file: string) => string;
  renumber?: true;
}[] = [
  {
    directory: "packages/db/drizzle/",
    pattern: /^(\d+)_[^/]+\.sql$/,
    fix: (file) =>
      `Merge main into the branch and move it to the next free number: \`bun scripts/renumber-migration.ts ${file.replace(/\.sql$/, "")} --next\`.`,
    renumber: true,
  },
];

export interface NumberedFile {
  /** Directory and number, like "packages/db/drizzle/1072". */
  slot: string;
  /** The number as the file name writes it, like "1072". */
  number: string;
  path: string;
}

/** The numbered files among these paths. */
export function numberedFiles(paths: string[]): NumberedFile[] {
  const found: NumberedFile[] = [];
  for (const path of paths)
    for (const { directory, pattern } of NUMBERED_FILES) {
      if (!path.startsWith(directory)) continue;
      const match = pattern.exec(path.slice(directory.length));
      if (match)
        found.push({
          slot: `${directory}${Number(match[1])}`,
          number: match[1]!,
          path,
        });
    }
  return found;
}

/** A change's added numbered files whose numbers main already uses for another file. */
export function takenNumbers(
  added: NumberedFile[],
  onMain: NumberedFile[],
): { file: NumberedFile; other: string }[] {
  const taken = new Map(onMain.map((file) => [file.slot, file.path]));
  return added.flatMap((file) => {
    const other = taken.get(file.slot);
    return other === undefined || other === file.path ? [] : [{ file, other }];
  });
}

/** Whether the batcher moves this numbered file to a free number itself. */
export function renumberable(file: NumberedFile): boolean {
  return NUMBERED_FILES.some(
    ({ directory, renumber }) => renumber === true && file.path.startsWith(directory),
  );
}

/**
 * Why a change's added numbered files cannot land on main: the first one whose
 * number main already uses for another file, or null.
 */
export function numberTaken(added: NumberedFile[], onMain: NumberedFile[]): string | null {
  const [first] = takenNumbers(added, onMain);
  if (!first) return null;
  const { file, other } = first;
  const name = (path: string) => path.slice(path.lastIndexOf("/") + 1);
  const entry = NUMBERED_FILES.find(({ directory }) => file.path.startsWith(directory))!;
  return `\`${name(file.path)}\` uses number ${file.number}, which main already uses for \`${name(other)}\`. ${entry.fix(name(file.path))}`;
}

export interface Settings {
  /** Once the oldest ready PR has waited this long, build a batch. */
  windowMs: number;
  maxBatch: number;
  /** A batch whose CI has not appeared after this long is rebuilt. */
  startTimeoutMs: number;
  /**
   * How many batches test at once: 2 builds the next batch on the running
   * batch's candidate (see `Manifest.stackedOn`); 1 tests one at a time.
   */
  concurrentBatches: number;
}

export const DEFAULT_SETTINGS: Settings = {
  windowMs: 3 * 60_000,
  maxBatch: 12,
  startTimeoutMs: 10 * 60_000,
  concurrentBatches: 2,
};

export interface QueuedPull {
  number: number;
  title: string;
  headSha: string;
  /** When it was (last) queued: the queue-ready label or auto-merge. */
  queuedAt: number;
  /** When PR CI passed on this exact head, or null while it has not. */
  greenAt: number | null;
  /**
   * Why the PR cannot land on main as it is and leaves the queue (a number
   * main already uses, a Version PR whose PR CI failed, a fork), or null.
   */
  conflict: string | null;
  /**
   * It conflicts with main in a way only its author can settle. It keeps its
   * place and label but is not batched until its branch merges main cleanly
   * and PR CI passes on that head. `noted` once it was told so for this head.
   * `recheck`: it is skipped only while it is in the running batch, whose
   * branch must not move; once out of it, it is checked (and regenerated) again.
   */
  parked: { reason: string; noted: boolean; recheck?: true } | null;
  /**
   * Added files whose numbers main already uses, which the batcher moves to
   * free numbers on the PR's branch before testing it; empty when none.
   */
  renumber: string[];
  /**
   * It conflicts with main. The batcher merges main into its branch and
   * regenerates the generated files that conflict, or parks it when other
   * files conflict too; it is not tested meanwhile.
   */
  regenerate: boolean;
  /** GitHub has not yet worked out whether it conflicts with the current main. */
  unsettled?: true;
  /** Numbered slots its added files use; two members of one batch never share one. */
  slots: string[];
  priority: boolean;
  version: boolean;
  /**
   * A Version PR that main has overtaken in files it also changes. It cannot
   * land as reviewed until it is regenerated; it keeps holding the queue.
   */
  behind: boolean;
  /** A Version PR's head commit time (epoch ms): its notices are looked up from then. */
  headAt?: number;
  controlPlane: boolean;
}

export interface Member {
  number: number;
  title: string;
  head: string;
  /** Tree after this member was merged into the candidate. */
  tree: string;
  version?: true;
}

export interface Manifest {
  schemaVersion: 2;
  id: string;
  base: string;
  members: Member[];
  /** Groups still to test, in order, while a failed batch is being bisected. */
  pending: number[][];
  /**
   * While a failed batch is being bisected: the CI jobs that failed in it, and
   * in the groups bisected before, also after a retry. A group of several PRs
   * failing only in these is split at once instead of being retried, since a
   * retry there almost never passes. Absent outside a bisection.
   */
  blame?: string[];
  /**
   * A priority batch built ahead of a bisection's next group. The next batch
   * after it is that group, so priority PRs and a bisection take turns.
   */
  aheadOfBisection?: true;
  /**
   * The rest of a batch cancelled because one of its PRs changed, built again
   * at once, ahead of a waiting CI change or priority PR. When it is cancelled
   * that way too, those get their turn first, so a batch that keeps losing
   * PRs cannot hold them back.
   */
  restarted?: true;
  /**
   * Built on batch `id`'s candidate while that batch was still testing. The
   * first `count` members are that batch's own, which land with it: this
   * batch lands only the members after them, and only once main is exactly
   * those `count` members landed on `base`. Its CI tests them all together,
   * so its receipt walks them all from `base` (scripts/ci/batch-receipt.ts).
   */
  stackedOn?: { id: string; count: number };
}

export interface BatchRun {
  id: number;
  workflow: string;
  status: string;
  conclusion: string | null;
  attempt: number;
  url: string;
  /**
   * For a finished run that did not pass: the jobs that failed or timed out in
   * its latest attempt (not the ones cancelled after them); null when GitHub
   * could not list them.
   */
  failedJobs?: string[] | null;
  /**
   * GitHub refused to run it again, neither its failed jobs nor in full: its
   * failure is final and is judged without a retry.
   */
  final?: true;
  /**
   * GitHub has left it queued without a single job for longer than a run
   * takes to start, and it never ran before: it will never run, so the batch
   * has no result from it (see `stuckRun` in pass.ts).
   */
  neverStarted?: true;
}

export interface Batch {
  branch: string;
  tip: string;
  manifest: Manifest;
  createdAt: number;
  runs: BatchRun[];
  /**
   * Members that pushed a new head whose merge at their place in the candidate
   * gives exactly the tree this batch tests: PR number to that new head.
   */
  sameTree?: Record<number, string>;
  /**
   * For a batch stacked on another: main is exactly that batch's members
   * landed in order on this batch's base, with the trees CI tested.
   */
  parentLanded?: boolean;
}

export interface Observation {
  now: number;
  mainSha: string;
  pulls: QueuedPull[];
  batches: Batch[];
}

export type Action =
  | {
      kind: "abandon";
      batch: Batch;
      reason: string;
      /** The member whose new head or departure from the queue ended the batch. */
      changed?: number;
      /** PRs of the batch built on this one, which were restarted with it. */
      alsoRestarted?: number[];
    }
  | { kind: "retry"; batch: Batch; runs: BatchRun[] }
  | { kind: "land"; batch: Batch }
  | { kind: "eject"; number: number; reason: string }
  | { kind: "renumber"; number: number; paths: string[] }
  | { kind: "regenerate"; number: number }
  | {
      kind: "build";
      members: QueuedPull[];
      pending: number[][];
      blame?: string[];
      aheadOfBisection?: true;
      restarted?: true;
      /** Build it on this running batch's candidate instead of on main. */
      stackedOn?: Batch;
    }
  /**
   * A PR that conflicts with main keeps its label and is skipped until its
   * branch merges main cleanly; it is told so once per head. One parked only
   * while in the running batch is told without that, as it is checked again.
   */
  | { kind: "park"; number: number; headSha: string; reason: string; recheck?: true }
  /** A queued Version PR holds main: nothing else builds until it lands or leaves the queue. */
  | {
      kind: "hold";
      number: number;
      headSha: string;
      headAt: number;
      behind: boolean;
    }
  | { kind: "wait"; until: number };

export type Verdict =
  | { kind: "running" }
  | { kind: "missing" }
  | { kind: "passed" }
  | { kind: "retry"; runs: BatchRun[] }
  /** `repeated`: it failed only in jobs its bisection already blamed, so it was not retried. */
  | { kind: "failed"; runs: BatchRun[]; repeated?: true };

const PASSING = new Set(["success", "skipped", "neutral"]);

/**
 * Attempts a batch run GitHub cancelled may use. A cancelled run (a job past
 * its time limit, or a GitHub outage) says nothing about the batch: the
 * batcher abandons a batch before it cancels its runs, so it never judges one
 * it cancelled itself. Such a run is retried instead of bisected, up to this
 * many attempts, so a test that hangs every time is still judged.
 */
export const CANCELLED_RUN_ATTEMPTS = 3;

/** A finished run that did not pass. */
export function failedRun(run: Pick<BatchRun, "status" | "conclusion">): boolean {
  return run.status === "completed" && !PASSING.has(run.conclusion ?? "");
}

export function isControlPlane(files: string[]): boolean {
  return files.some((file) => CONTROL_PLANE.some((pattern) => pattern.test(file)));
}

/** Every workflow the batch push started must pass, and CI must be one of them. */
export function verdict(batch: Batch, now: number, settings: Settings): Verdict {
  const ci = batch.runs.filter((run) => run.workflow === CI_WORKFLOW);
  if (!ci.length)
    return now - batch.createdAt > settings.startTimeoutMs
      ? { kind: "missing" }
      : { kind: "running" };
  // A run GitHub will not run again fails the batch as it is, also while
  // another run's retry is still going; asking again every pass would hold
  // the queue forever.
  if (batch.runs.some((run) => run.final))
    return { kind: "failed", runs: batch.runs.filter(failedRun) };
  // Nor would waiting for a run GitHub will never start. It tested nothing,
  // so the batch is built again rather than judged on it.
  if (batch.runs.some((run) => run.neverStarted)) return { kind: "missing" };
  if (batch.runs.some((run) => run.status !== "completed")) return { kind: "running" };
  const failed = batch.runs.filter((run) => !PASSING.has(run.conclusion ?? ""));
  if (!failed.length) return { kind: "passed" };
  // Bisecting a batch GitHub cancelled would test every half again for a
  // failure none of its PRs caused.
  if (failed.every((run) => run.conclusion === "cancelled" && run.attempt < CANCELLED_RUN_ATTEMPTS))
    return { kind: "retry", runs: failed };
  // One cheap retry of only the failed jobs absorbs flaky tests before blame.
  if (failed.every((run) => run.attempt < 2))
    return repeatsBlame(batch, failed)
      ? { kind: "failed", runs: failed, repeated: true }
      : { kind: "retry", runs: failed };
  return { kind: "failed", runs: failed };
}

/**
 * A group of several PRs bisected from a failed batch fails only in jobs that
 * batch already failed also after a retry: retrying it would almost surely
 * fail again. A single PR is always retried before it is ejected, so a flaky
 * job here costs at most one more split, never an innocent PR's place.
 */
function repeatsBlame(batch: Batch, failed: BatchRun[]): boolean {
  const blame = new Set(batch.manifest.blame ?? []);
  if (!blame.size || ownMembers(batch.manifest).length < 2) return false;
  return failed.every(
    (run) => !!run.failedJobs?.length && run.failedJobs.every((job) => blame.has(job)),
  );
}

/** The jobs a failed verdict confirms, added to what the bisection blamed before. */
function blamed(before: string[], runs: BatchRun[]): string[] {
  return [...new Set([...before, ...runs.flatMap((run) => run.failedJobs ?? [])])].sort();
}

function fifo(a: QueuedPull, b: QueuedPull) {
  return a.queuedAt - b.queuedAt || a.number - b.number;
}

/** When a PR became ready to batch: queued and green on its current head. */
export function readyAt(pull: QueuedPull): number {
  return Math.max(pull.queuedAt, pull.greenAt ?? Infinity);
}

/**
 * Choose the next batch. A queued Version PR holds the queue: it builds alone
 * once it is green and current with main, and nothing else builds before it
 * lands, so a release operator gets a stable main. Then priority PRs go
 * first, and ready PRs in queue order fill the rest of their batch, so
 * priority PRs that arrive one at a time do not each take a round alone.
 * While a failed batch is being split, a priority batch has no fill, and
 * priority batches and its halves take turns: after a priority batch or a
 * Version PR went ahead of a half, that half goes next, and the halves run
 * oldest first, so neither a steady stream of priority PRs nor PRs queued
 * later can hold a bisection back. Then ready PRs in queue order.
 * CI and batcher changes run alone; while a failed batch is being split, the
 * oldest one outside its halves takes turns with them when no priority PR
 * waits. The rest of an ordinary batch cancelled because one of its PRs
 * changed is no bisection: `decide` builds it first, once (`halvesFirst`).
 * A priority PR already in a failed batch's halves keeps its place there:
 * building every priority PR again would retest the batch that just failed,
 * unsplit, on every pass.
 */
export function nextBatch(
  pulls: QueuedPull[],
  carriedPending: number[][],
  now: number,
  settings: Settings,
  blame: string[] = [],
  halvesFirst = false,
): Action | null {
  const version = pulls.filter((p) => p.version && p.conflict === null).sort(fifo)[0];
  // The batcher never renumbers a Version PR, so green and current is enough.
  if (version)
    return version.greenAt !== null && !version.behind
      ? { kind: "build", members: [version], pending: carriedPending }
      : {
          kind: "hold",
          number: version.number,
          headSha: version.headSha,
          headAt: version.headAt ?? 0,
          behind: version.behind,
        };

  const ready = pulls
    .filter(
      (p) =>
        p.greenAt !== null &&
        p.conflict === null &&
        p.parked === null &&
        !p.renumber.length &&
        !p.regenerate,
    )
    .sort(fifo);
  if (!ready.length) return null;
  const alone = (p: QueuedPull) => p.controlPlane;

  // A failed batch's halves only count while their PRs are still queued and
  // ready. A PR that left the queue, conflicts or was pushed again drops out of
  // its half; it comes back through the ordinary queue. Otherwise a half whose
  // PRs all left would be carried forever and keep every priority batch from
  // being filled.
  const readyNumbers = new Set(ready.map((p) => p.number));
  const pending = carriedPending
    .map((group) => group.filter((n) => readyNumbers.has(n)))
    .filter((group) => group.length);

  const bisecting = new Set(pending.flat());
  const urgent = ready.filter((p) => p.priority && !bisecting.has(p.number));
  if (urgent.length && !(halvesFirst && pending.length)) {
    const ahead = pending.length ? { aheadOfBisection: true as const } : {};
    const first = urgent[0]!;
    if (alone(first)) return { kind: "build", members: [first], pending, ...ahead };
    // The oldest ready PRs fill the rest without waiting for the batching
    // window, after the priority PRs. While a failed batch is being split
    // there is no fill: PRs queued after its halves would otherwise go ahead
    // of them, and a larger batch ahead of a bisection is likelier to fail
    // and add halves of its own.
    const fill = pending.length ? [] : ready.filter((p) => !p.priority);
    const members = compatible(
      [...urgent, ...fill].filter((p) => !alone(p)),
      settings,
    );
    return { kind: "build", members, pending, ...ahead };
  }

  // A CI or batcher change outside the halves runs alone, so no priority fill
  // can carry it, and new failures can keep a bisection going for as long as PRs
  // keep arriving. When no priority PR is waiting, the oldest such change takes
  // the turn a priority batch would: it goes ahead of the next half, and that
  // half goes after it, so the two take turns.
  const starved =
    pending.length && !halvesFirst
      ? ready.find((p) => alone(p) && !bisecting.has(p.number))
      : undefined;
  // It carries what the bisection blamed, so the half after it keeps it.
  if (starved)
    return {
      kind: "build",
      members: [starved],
      pending,
      aheadOfBisection: true,
      ...(blame.length ? { blame } : {}),
    };

  // The halves run in the order they were queued, oldest first. A split
  // already puts a batch's priority PRs in its first half, so ordering by
  // priority again here would only let newer halves, which many priority PRs
  // start, go ahead of older ones indefinitely.
  for (const index of pending.keys()) {
    const group = pending[index]!.map((n) => ready.find((p) => p.number === n)).filter(
      (p): p is QueuedPull => p !== undefined,
    );
    if (!group.length) continue;
    const rest = pending.filter((_, other) => other !== index);
    // Only a group of the bisection is judged against what it blamed; a
    // priority or Version PR in between drops it, which costs only retries.
    const carried = blame.length ? { blame } : {};
    // A member that runs alone goes first; the others stay together, so the
    // group is not tested one member at a time.
    const single = group.find(alone);
    if (single) {
      const others = group.filter((p) => p !== single).map((p) => p.number);
      return {
        kind: "build",
        members: [single],
        pending: others.length ? [others, ...rest] : rest,
        ...carried,
      };
    }
    // A group larger than a batch runs its first maxBatch PRs; the others stay
    // next in line as their own group instead of dropping out of the retest.
    const overflow = group.slice(settings.maxBatch).map((p) => p.number);
    return {
      kind: "build",
      members: group.slice(0, settings.maxBatch),
      pending: overflow.length ? [overflow, ...rest] : rest,
      ...carried,
    };
  }

  if (alone(ready[0]!)) return { kind: "build", members: [ready[0]!], pending: [] };
  const members = compatible(
    ready.filter((p) => !p.controlPlane),
    settings,
  );
  if (members.length < settings.maxBatch) {
    const oldest = Math.min(...members.map(readyAt));
    if (now - oldest < settings.windowMs)
      return { kind: "wait", until: oldest + settings.windowMs };
  }
  return { kind: "build", members, pending: [] };
}

/** Up to maxBatch PRs in order, skipping any that adds a number an earlier one adds. */
function compatible(candidates: QueuedPull[], settings: Settings): QueuedPull[] {
  const members: QueuedPull[] = [];
  const taken = new Set<string>();
  for (const pull of candidates) {
    if (pull.slots.some((slot) => taken.has(slot))) continue;
    members.push(pull);
    for (const slot of pull.slots) taken.add(slot);
    if (members.length === settings.maxBatch) break;
  }
  return members;
}

function split<T>(items: T[]): [T[], T[]] {
  const half = Math.ceil(items.length / 2);
  return [items.slice(0, half), items.slice(half)];
}

/**
 * A bisection's remaining groups as one group, in their order with the groups
 * that hold a priority PR first, as they would have run. Two PRs that add the
 * same migration number never share a batch, so a PR that would clash goes to
 * the next group it fits in. A group of more than a batch tests its first
 * maxBatch PRs and keeps the others next in line as their own group (see
 * nextBatch).
 */
function rejoined(pending: number[][], pull: (n: number) => QueuedPull | undefined): number[][] {
  const priority = (n: number) => pull(n)?.priority === true;
  const urgent = pending.filter((group) => group.some(priority));
  const rest = pending.filter((group) => !group.some(priority));
  const groups: { numbers: number[]; taken: Set<string> }[] = [];
  for (const number of [...urgent, ...rest].flat()) {
    const slots = pull(number)?.slots ?? [];
    let group = groups.find((g) => !slots.some((slot) => g.taken.has(slot)));
    if (!group) groups.push((group = { numbers: [], taken: new Set() }));
    group.numbers.push(number);
    for (const slot of slots) group.taken.add(slot);
  }
  return groups.map((g) => g.numbers);
}

/**
 * The members a batch lands itself: without those of the batch it was
 * stacked on, which land with that batch.
 */
export function ownMembers(manifest: Pick<Manifest, "members" | "stackedOn">): Member[] {
  return manifest.members.slice(manifest.stackedOn?.count ?? 0);
}

/**
 * The batch to build on the running batch's candidate while that one tests,
 * so two batches test at once (see `Manifest.stackedOn`). Only an ordinary
 * batch is built on: not a bisection's group, a batch ahead of one, a
 * Version PR or a CI change, whose result decides what runs next.
 * What goes on it is what would go next anyway, without the running batch's
 * PRs and those adding a number one of them adds. A CI change or Version PR
 * next in line waits for the running batch instead.
 */
export function stackOn(
  front: Batch,
  pulls: QueuedPull[],
  byNumber: Map<number, QueuedPull>,
  now: number,
  settings: Settings,
): Action | null {
  if (settings.concurrentBatches < 2) return null;
  const { manifest } = front;
  const own = ownMembers(manifest);
  if (manifest.pending.length || manifest.blame?.length || manifest.aheadOfBisection) return null;
  if (own.some((m) => m.version || byNumber.get(m.number)?.controlPlane !== false)) return null;
  const numbers = new Set(own.map((m) => m.number));
  const taken = new Set(own.flatMap((m) => byNumber.get(m.number)?.slots ?? []));
  const next = nextBatch(
    pulls.filter(
      (p) =>
        p.conflict === null && !numbers.has(p.number) && !p.slots.some((slot) => taken.has(slot)),
    ),
    [],
    now,
    settings,
  );
  if (next?.kind === "wait") return next;
  if (next?.kind !== "build" || next.members.some((p) => p.controlPlane || p.version)) return null;
  return { ...next, pending: [], stackedOn: front };
}

/**
 * The batches running now: the front one, which lands next, and the one
 * stacked on its candidate, if any. Any others are extra and abandoned.
 */
export function runningBatches<T extends { createdAt: number; manifest: Manifest }>(
  batches: T[],
): { front?: T; stacked?: T; extras: T[] } {
  // Commit dates have one-second resolution: of two built in the same
  // second, the one built on another is the newer.
  const sorted = [...batches].sort(
    (a, b) =>
      b.createdAt - a.createdAt || Number(!!b.manifest.stackedOn) - Number(!!a.manifest.stackedOn),
  );
  const newest = sorted[0];
  const parent = newest?.manifest.stackedOn
    ? sorted.find((b) => b !== newest && b.manifest.id === newest.manifest.stackedOn!.id)
    : undefined;
  const front = parent ?? newest;
  const stacked = parent ? newest : undefined;
  return {
    ...(front ? { front } : {}),
    ...(stacked ? { stacked } : {}),
    extras: sorted.filter((b) => b !== front && b !== stacked),
  };
}

/**
 * Label changes that make the `in-batch` label name exactly the running
 * batch's members, given the PRs that carry it now.
 */
export function inBatchChanges(
  members: number[],
  labelled: number[],
): { add: number[]; remove: number[] } {
  const want = new Set(members);
  const have = new Set(labelled);
  return {
    add: members.filter((n) => !have.has(n)),
    remove: labelled.filter((n) => !want.has(n)),
  };
}

/** Decide everything one pass should do, in order. */
export function decide(observation: Observation, settings: Settings = DEFAULT_SETTINGS): Action[] {
  const { now, mainSha } = observation;
  const actions: Action[] = [];
  let pulls = observation.pulls;
  let pending: number[][] = [];
  let blame: string[] = [];
  // A finished priority batch or Version PR that went ahead of a bisection
  // hands the next turn to the bisection.
  let halvesFirst = false;
  // The PRs of an ordinary batch cancelled because one of them changed.
  let restart: Set<number> | null = null;
  const byNumber = new Map(pulls.map((p) => [p.number, p]));

  for (const pull of pulls)
    if (pull.conflict !== null)
      actions.push({
        kind: "eject",
        number: pull.number,
        reason: pull.conflict,
      });
    else if (pull.parked !== null) {
      if (!pull.parked.noted)
        actions.push({
          kind: "park",
          number: pull.number,
          headSha: pull.headSha,
          reason: pull.parked.reason,
          ...(pull.parked.recheck ? { recheck: true as const } : {}),
        });
    } else if (pull.regenerate) actions.push({ kind: "regenerate", number: pull.number });
    else if (pull.renumber.length)
      actions.push({
        kind: "renumber",
        number: pull.number,
        paths: pull.renumber,
      });

  const { front: batch, stacked, extras } = runningBatches(observation.batches);
  for (const extra of extras)
    actions.push({
      kind: "abandon",
      batch: extra,
      reason: "only one batch runs at a time, and one built on it",
    });
  // The batch built on the front one cannot land without it as tested.
  const dropStacked = (reason: string) => {
    if (stacked) actions.push({ kind: "abandon", batch: stacked, reason });
  };
  // While the front batch tests, judge the one built on it as far as it can
  // be before the front one lands, or build one on it.
  const ahead = (front: Batch): Action[] => {
    if (stacked && settings.concurrentBatches < 2) {
      actions.push({ kind: "abandon", batch: stacked, reason: "only one batch runs at a time" });
      return actions;
    }
    if (stacked) {
      const own = ownMembers(stacked.manifest);
      const left = own.find(
        (m) =>
          byNumber.get(m.number)?.headSha !== (stacked.sameTree?.[m.number] ?? m.head) ||
          byNumber.get(m.number)?.parked,
      );
      let reason: string | null = null;
      if (stacked.manifest.base !== mainSha) reason = "main moved since the batch was built";
      else if (left)
        reason = !byNumber.has(left.number)
          ? `#${left.number} left the queue`
          : byNumber.get(left.number)!.parked
            ? `#${left.number} conflicts with main`
            : `#${left.number} has a new head`;
      else {
        const result = verdict(stacked, now, settings);
        if (result.kind === "missing") reason = "its CI never started";
        else {
          // A result is judged once the front batch landed: a failure may be
          // the front batch's.
          if (result.kind === "retry")
            actions.push({ kind: "retry", batch: stacked, runs: result.runs });
          return actions;
        }
      }
      actions.push({
        kind: "abandon",
        batch: stacked,
        reason,
        ...(left ? { changed: left.number } : {}),
      });
    }
    const next = stackOn(front, pulls, byNumber, now, settings);
    if (next) actions.push(next);
    return actions;
  };

  if (batch) {
    const { manifest } = batch;
    const own = ownMembers(manifest);
    const numbers = own.map((m) => m.number);
    // An interrupted batch is tested again first, keeping any bisection. One
    // that went ahead of a bisection is not one of its halves: its PRs go back
    // to the queue, so they cannot become a half ahead of the older ones.
    pending =
      manifest.aheadOfBisection === true ? manifest.pending : [numbers, ...manifest.pending];
    blame = manifest.blame ?? [];
    // A Version PR always builds ahead of any halves, as a priority batch can.
    const wentAhead = manifest.aheadOfBisection === true || manifest.members[0]?.version === true;
    // A new head that tests to the same tree (main merged in again, a rebase)
    // changes nothing this batch tests, so it does not restart it. A member
    // that now conflicts with main is rebuilt out of it, though it stays queued.
    const left = own.find(
      (m) =>
        byNumber.get(m.number)?.headSha !== (batch.sameTree?.[m.number] ?? m.head) ||
        byNumber.get(m.number)?.parked,
    );
    // A priority PR goes into the next batch; it never cancels a running one.
    let reason: string | null = null;
    let changed: number | undefined;
    // A batch built on another one stands on main only once that one landed:
    // on its own base it lacks that one's PRs.
    const onMain = manifest.stackedOn ? batch.parentLanded === true : manifest.base === mainSha;
    if (!onMain)
      reason = manifest.stackedOn
        ? `the batch it was built on, \`${manifest.stackedOn.id}\`, did not land as tested`
        : "main moved since the batch was built";
    else if (left) {
      changed = left.number;
      const current = byNumber.get(left.number);
      reason = !current
        ? `#${left.number} left the queue`
        : current.parked
          ? `#${left.number} conflicts with main`
          : `#${left.number} has a new head`;
    }
    if (reason) {
      actions.push({
        kind: "abandon",
        batch,
        reason,
        ...(changed === undefined ? {} : { changed }),
        ...(changed !== undefined && stacked
          ? { alsoRestarted: ownMembers(stacked.manifest).map((m) => m.number) }
          : {}),
      });
      dropStacked(`the batch it was built on, \`${manifest.id}\`, was cancelled`);
      // Nothing failed, so there is no bisection to take turns with: the rest
      // is built again at once. Only once in a row, though: a CI change or
      // priority PR waiting behind a batch restarted already goes next.
      const bisecting =
        wentAhead || manifest.pending.length > 0 || (manifest.blame?.length ?? 0) > 0;
      if (changed !== undefined && !bisecting && !manifest.restarted) {
        restart = new Set(numbers);
        halvesFirst = true;
      }
    } else {
      const result = verdict(batch, now, settings);
      if (result.kind === "running") return ahead(batch);
      if (result.kind === "missing") {
        actions.push({
          kind: "abandon",
          batch,
          reason: "its CI never started",
        });
        dropStacked(`the batch it was built on, \`${manifest.id}\`, never started CI`);
      } else if (result.kind === "retry") {
        actions.push({ kind: "retry", batch, runs: result.runs });
        return ahead(batch);
      } else if (result.kind === "passed") {
        halvesFirst = wentAhead;
        actions.push({ kind: "land", batch });
        // The batch built on it is judged once it landed, in the next round.
        if (stacked) return actions;
        const landed = new Set(numbers);
        pulls = pulls.filter((p) => !landed.has(p.number));
        pending = manifest.pending;
      }
      if (result.kind !== "failed") {
        // It never started or it landed: nothing to split.
      } else {
        actions.push({
          kind: "abandon",
          batch,
          reason: result.repeated
            ? "its CI failed only in jobs the batch it was split from failed also after a retry, so it is split without another retry"
            : "its CI failed",
        });
        dropStacked(`the batch it was built on, \`${manifest.id}\`, failed`);
        // What a batch built ahead of a bisection failed in says nothing about
        // the bisection's halves.
        if (manifest.aheadOfBisection !== true) blame = blamed(blame, result.runs);
        halvesFirst = wentAhead;
        if (numbers.length === 1) {
          const final = result.runs.find((r) => r.final);
          const run = result.runs.find((r) => r.workflow === CI_WORKFLOW) ?? result.runs[0]!;
          actions.push({
            kind: "eject",
            number: numbers[0]!,
            reason: final
              ? `it failed CI on top of main, and GitHub will not run it again: ${final.url}`
              : `it failed CI on top of main, also after a retry: ${run.url}`,
          });
          pulls = pulls.filter((p) => p.number !== numbers[0]);
          // The bisection found what broke it. The groups it still holds were
          // split off only on the way to that PR, so they are retested
          // together again rather than one group per round; a group that
          // still fails is split again as any batch is. A PR ejected ahead
          // of a bisection, or a Version PR (built alone in between), found
          // nothing about its groups, so they stay as they are.
          if (manifest.aheadOfBisection === true || manifest.members[0]?.version === true)
            pending = manifest.pending;
          else {
            pending = rejoined(manifest.pending, (n) => byNumber.get(n));
            blame = [];
          }
        } else {
          // Bisect: test the first half now and keep the second half next in
          // line. Priority PRs among others are tested on their own first, so
          // a broken fill delays them one round and a broken one is found in one.
          // The fill is halved too once it has at least two PRs and at least as
          // many as the priority group: it is then at least as likely to hold
          // what broke the batch, and testing it whole again would usually only
          // fail once more (with a retry when no blame is carried) before the
          // same split.
          const urgent = numbers.filter((n) => byNumber.get(n)?.priority);
          const fill = numbers.filter((n) => !urgent.includes(n));
          const halves =
            urgent.length && fill.length
              ? [
                  urgent,
                  ...(fill.length >= 2 && fill.length >= urgent.length ? split(fill) : [fill]),
                ]
              : split(numbers);
          // A batch that went ahead of a bisection queues its halves behind
          // that bisection's halves, so new failures cannot keep pushing older
          // halves back. Its blame belongs to its own halves, not the older ones.
          if (manifest.aheadOfBisection === true) {
            pending = [...manifest.pending, ...halves];
            blame = [];
          } else pending = [...halves, ...manifest.pending];
        }
      }
    }
  }

  const next = nextBatch(
    pulls.filter((p) => p.conflict === null),
    pending,
    now,
    settings,
    blame,
    halvesFirst,
  );
  if (next?.kind === "build" && next.members.some((p) => restart?.has(p.number)))
    actions.push({ ...next, restarted: true });
  else if (next) actions.push(next);
  return actions;
}

export function batchTitle(id: string, members: { number: number }[]): string {
  return `Batch ${id}: ${members.map((m) => `#${m.number}`).join(", ")}`;
}

export function renderManifest(manifest: Manifest): string {
  const on = manifest.stackedOn ? ` (on batch ${manifest.stackedOn.id})` : "";
  return `${batchTitle(manifest.id, ownMembers(manifest))}${on}\n\n${MANIFEST_TRAILER}${JSON.stringify(manifest)}\n`;
}

export function parseManifest(message: string): Manifest | null {
  const line = message.split("\n").find((l) => l.startsWith(MANIFEST_TRAILER));
  if (!line) return null;
  try {
    const value = JSON.parse(line.slice(MANIFEST_TRAILER.length)) as Manifest;
    const sha = /^[0-9a-f]{40}$/;
    if (
      value.schemaVersion !== 2 ||
      !/^[0-9a-f]{12}$/.test(value.id) ||
      !sha.test(value.base) ||
      !Array.isArray(value.members) ||
      !value.members.length ||
      value.members.some(
        (m) =>
          !Number.isSafeInteger(m.number) ||
          typeof m.title !== "string" ||
          !sha.test(m.head) ||
          !sha.test(m.tree),
      ) ||
      !Array.isArray(value.pending) ||
      value.pending.some((g) => !Array.isArray(g) || g.some((n) => !Number.isSafeInteger(n))) ||
      (value.blame !== undefined &&
        (!Array.isArray(value.blame) || value.blame.some((job) => typeof job !== "string"))) ||
      (value.aheadOfBisection !== undefined && value.aheadOfBisection !== true) ||
      (value.restarted !== undefined && value.restarted !== true) ||
      (value.stackedOn !== undefined &&
        (typeof value.stackedOn !== "object" ||
          value.stackedOn === null ||
          !/^[0-9a-f]{12}$/.test(value.stackedOn.id) ||
          !Number.isSafeInteger(value.stackedOn.count) ||
          value.stackedOn.count < 1 ||
          value.stackedOn.count >= value.members.length))
    )
      return null;
    return value;
  } catch {
    return null;
  }
}

/** The landed commit title: the PR title with its number, like a GitHub squash. */
export function squashTitle(member: Pick<Member, "number" | "title">): string {
  const title = member.title.trim().replace(/\s*\(#\d+\)$/, "");
  return `${title} (#${member.number})`;
}
