import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CheckSummary,
  CommitSummary,
  GitHub,
  MergeResult,
  PullFile,
  PullSummary,
  RunSummary,
} from "./github";
import { GitHubError, GitHubNetworkError } from "./github";
import {
  CI_WORKFLOW,
  DEFAULT_SETTINGS,
  IN_BATCH_LABEL,
  PRIORITY_LABEL,
  QUEUE_LABEL,
  parseManifest,
} from "./model";
import { LandingMismatch, PR_WORKFLOW, run } from "./pass";
import type { Regeneration } from "./regenerate";
import type { RepoFile, TreeEntry } from "./renumber";

const NOW = 1_800_000_000_000;
const hash = (value: string) => createHash("sha1").update(value).digest("hex");
/** What GitHub answers when it will not run a workflow run again. */
const refusedRerun = (path: string) =>
  new GitHubError(
    403,
    path,
    '{"message":"This workflow run cannot be retried","documentation_url":"https://docs.github.com/rest/actions/workflow-runs","status":"403"}',
  );

interface FakePull {
  number: number;
  title: string;
  head: string;
  files: string[];
  labels: string[];
  green: boolean;
  /** Its PR CI finished on this head without passing. */
  ciFailed?: boolean;
  /** Its PR CI on this head: still running, or finished another way than passing. */
  ci?: "running" | "cancelled" | "timed_out";
  /** When its head was committed, if not ten minutes ago. */
  headAt?: number;
  mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  /** Its branch is in a fork. */
  fork?: boolean;
  /** Who else wrote its commits, as "Name <email>". */
  coAuthors?: string[];
  merged?: string;
  headRef?: string;
  conflicting?: boolean;
}

/**
 * GitHub in memory. A tree is the sorted set of PR heads applied on top of the
 * root commit, so a batch candidate and the squash commits that land it agree
 * exactly when they apply the same heads.
 */
class FakeGitHub implements GitHub {
  commits = new Map<string, CommitSummary & { applied: string[]; parents: string[] }>();
  refs = new Map<string, string>();
  pulls = new Map<number, FakePull>();
  runsBySha = new Map<string, RunSummary[]>();
  comments: { number: number; body: string }[] = [];
  conflicts: [string, string][] = [];
  log: string[] = [];
  /** Lets a test corrupt what GitHub lands. */
  landedExtra: string[] = [];
  /** A head that applies exactly what another head applies, like main merged in again. */
  sameContent = new Map<string, string>();
  /** File texts, the same at every commit unless `textsAt` has that commit. */
  texts = new Map<string, string>();
  /** File texts at one commit, replacing `texts` there. */
  textsAt = new Map<string, Map<string, string>>();
  trees = new Map<string, { base: string; entries: TreeEntry[] }>();
  branchUpdates: { name: string; sha: string }[] = [];
  /** Commits that files and directory listings were read at, after observing. */
  reads: string[] = [];
  /** How GitHub answers a branch update: refuse it, or refuse it because the branch just moved. */
  updateRefusal: "refused" | "moved" | null = null;
  /** Thrown by readFiles, to stand for GitHub or the planner failing. */
  readFailure: Error | null = null;
  /** Thrown by comment, to stand for GitHub failing after a branch update. */
  commentFailure: Error | null = null;
  /** Exact branch names looked up with branchHead. */
  headLookups: string[] = [];
  /** Heads whose compare lists too many files to show. */
  tooManyFiles = new Set<string>();
  /** The `since` of every comment lookup. */
  commentLookups: number[] = [];
  /** Lets a test make label writes fail. */
  labelsFail = false;
  createdLabels: string[] = [];
  /** How many PRs each lookup of commits asked for. */
  commitLookups: number[] = [];

  constructor() {
    this.root = this.store([], [], "root");
    this.refs.set("main", this.root);
  }

  root: string;

  /** Make a PR's head a real commit: the root plus that PR. */
  headCommit(number: number) {
    const head = this.pulls.get(number)!.head;
    const tree = hash(`tree:${head}`);
    this.commits.set(head, {
      sha: head,
      tree,
      message: `head ${number}`,
      date: NOW,
      applied: [head],
      parents: [this.root],
    });
  }

  store(applied: string[], parents: string[], message: string) {
    const sorted = [...new Set(applied)].sort();
    const tree = hash(`tree:${sorted.join(",")}`);
    const sha = hash(`commit:${tree}:${parents.join(",")}:${message}`);
    this.commits.set(sha, { sha, tree, message, date: NOW, applied: sorted, parents });
    return sha;
  }

  content(head: string) {
    return this.sameContent.get(head) ?? head;
  }

  addPull(number: number, extra: Partial<FakePull> = {}) {
    this.pulls.set(number, {
      number,
      title: `Change ${number}`,
      head: hash(`head:${number}`),
      files: [`packages/p${number}/index.ts`],
      labels: [QUEUE_LABEL],
      green: true,
      ...extra,
    });
  }

  async mainSha() {
    return this.refs.get("main")!;
  }

  async queuedPulls(): Promise<PullSummary[]> {
    return [...this.pulls.values()]
      .filter((p) => !p.merged && p.labels.includes(QUEUE_LABEL))
      .map((p) => ({
        id: `node${p.number}`,
        number: p.number,
        title: p.title,
        headSha: p.head,
        headRef: this.headRef(p),
        sameRepository: !p.fork,
        draft: false,
        mergeable:
          p.mergeable ?? (p.conflicting ? ("CONFLICTING" as const) : ("MERGEABLE" as const)),
        labels: p.labels,
        labeledAt: NOW - 3_600_000 + p.number,
        autoMergeAt: null,
      }));
  }

  headRef(p: FakePull) {
    return p.headRef ?? (p.title === "Version" ? "changeset-release/main" : `branch-${p.number}`);
  }

  async check(headSha: string): Promise<CheckSummary | null> {
    const pull = [...this.pulls.values()].find((p) => p.head === headSha);
    if (pull?.ci)
      return {
        status: pull.ci === "running" ? "in_progress" : "completed",
        conclusion: pull.ci === "running" ? null : pull.ci,
        completedAt: pull.ci === "running" ? null : NOW - 3_600_000,
        workflow: PR_WORKFLOW,
        runHeadSha: headSha,
      };
    if (pull?.ciFailed)
      return {
        status: "completed",
        conclusion: "failure",
        completedAt: NOW - 3_600_000,
        workflow: PR_WORKFLOW,
        runHeadSha: headSha,
      };
    if (!pull?.green) return null;
    return {
      status: "completed",
      conclusion: "success",
      completedAt: NOW - 3_600_000,
      workflow: PR_WORKFLOW,
      runHeadSha: headSha,
    };
  }

  async pullFiles(number: number): Promise<PullFile[] | null> {
    return this.pulls.get(number)!.files.map((path) => ({ path, status: "added" }));
  }

  async coAuthors(number: number) {
    this.log.push(`co-authors #${number}`);
    return this.pulls.get(number)!.coAuthors ?? [];
  }

  async pullCommits(numbers: number[]): Promise<Map<number, string[] | null>> {
    this.commitLookups.push(numbers.length);
    return new Map(numbers.map((number) => [number, [this.pulls.get(number)!.head]]));
  }

  /** The files of every PR applied in that commit, directly in the directory. */
  async listDirectory(path: string, ref: string) {
    if (ref !== this.refs.get("main")) this.reads.push(ref);
    const applied = new Set(this.commits.get(ref)!.applied);
    return [...this.pulls.values()]
      .filter((p) => applied.has(p.head))
      .flatMap((p) => p.files)
      .filter((file) => file.slice(0, file.lastIndexOf("/")) === path);
  }

  async readFiles(ref: string, paths: string[]) {
    this.reads.push(ref);
    if (this.readFailure) throw this.readFailure;
    const texts = this.textsAt.get(ref) ?? this.texts;
    const files = new Map<string, RepoFile>();
    for (const path of paths) {
      const text = texts.get(path);
      if (text !== undefined) files.set(path, { text, mode: "100644", oid: hash(`blob:${text}`) });
    }
    return files;
  }

  /** The merge base is `base` itself when `head` already contains it. */
  async compareFiles(base: string, head: string) {
    const from = this.commits.get(base);
    // A known commit brings what it applies; a PR head brings itself on the root.
    const to = this.commits.get(head)?.applied ?? [this.content(head)];
    const contained = from && from.applied.every((item) => to.includes(item));
    const mergeBase = contained ? base : this.root;
    const before = new Set(this.commits.get(mergeBase)!.applied);
    const changed = to.filter((item) => !before.has(item));
    const files = [...this.pulls.values()]
      .filter((p) => changed.includes(this.content(p.head)))
      .flatMap((p) => p.files);
    return { files: this.tooManyFiles.has(head) ? null : files, mergeBase };
  }

  async branches(prefix: string) {
    const pullBranches = [...this.pulls.values()].map((p) => [this.headRef(p), p.head] as const);
    return [...this.refs, ...pullBranches]
      .filter(([name]) => name.startsWith(prefix))
      .map(([name, sha]) => ({ name, sha }));
  }

  async branchHead(name: string) {
    this.headLookups.push(name);
    const pull = [...this.pulls.values()].find((p) => this.headRef(p) === name);
    return pull?.head ?? this.refs.get(name) ?? null;
  }

  async commit(sha: string) {
    const commit = this.commits.get(sha);
    if (commit) return commit;
    // A PR head the test did not make a real commit: the root plus that PR.
    const pull = [...this.pulls.values()].find((p) => p.head === sha);
    if (!pull) throw new Error(`no commit ${sha}`);
    return {
      sha,
      tree: hash(`tree:${sha}`),
      message: `head ${pull.number}`,
      date: pull.headAt ?? NOW - 600_000,
      applied: [sha],
      parents: [this.root],
    };
  }

  async runs(_branch: string, sha: string) {
    return this.runsBySha.get(sha) ?? [];
  }

  /** Regeneration runs by PR head, newest first, with the result each uploaded. */
  regenerationRuns = new Map<string, (RunSummary & { result: string | null })[]>();
  dispatches: { pull: number; head: string; main: string }[] = [];
  /** How a dispatched regeneration run ends; unset leaves it running. */
  regenerateWith:
    | ((input: { pull: number; head: string; main: string }) => {
        conclusion: string;
        result: Regeneration | null;
      })
    | null = null;
  blobs = new Map<string, string>();

  async regenerations(_pull: number, head: string) {
    return (this.regenerationRuns.get(head) ?? []).map(({ result: _, ...summary }) => summary);
  }

  async dispatchRegeneration(pull: number, head: string, main: string) {
    this.dispatches.push({ pull, head, main });
    const ended = this.regenerateWith?.({ pull, head, main });
    const id = 9_000 + this.dispatches.length;
    this.regenerationRuns.set(head, [
      {
        id,
        workflow: ".github/workflows/regenerate-generated.yml",
        status: ended ? "completed" : "in_progress",
        conclusion: ended?.conclusion ?? null,
        attempt: 1,
        url: `https://github.com/o/r/actions/runs/${id}`,
        result: ended?.result ? JSON.stringify(ended.result) : null,
      },
      ...(this.regenerationRuns.get(head) ?? []),
    ]);
  }

  async artifactText(runId: number) {
    for (const runs of this.regenerationRuns.values())
      for (const entry of runs) if (entry.id === runId) return entry.result;
    return null;
  }

  async createBlob(content: string) {
    const sha = hash(`blob:${Buffer.from(content, "base64").toString()}`);
    this.blobs.set(sha, content);
    return sha;
  }

  async createBranch(name: string, sha: string) {
    if (this.refs.has(name)) throw new Error(`${name} exists`);
    this.refs.set(name, sha);
    this.log.push(`create ${name}`);
  }

  async deleteBranch(name: string) {
    this.refs.delete(name);
  }

  async mergeInto(branch: string, head: string, message: string): Promise<MergeResult> {
    const base = this.commits.get(this.refs.get(branch)!)!;
    if (
      this.conflicts.some(
        ([a, b]) =>
          (a === head && base.applied.includes(b)) || (b === head && base.applied.includes(a)),
      )
    )
      return { kind: "conflict" };
    // A known commit (main) brings what it applies; a PR head brings itself.
    const incoming = this.commits.get(head)?.applied ?? [this.content(head)];
    const sha = this.store([...base.applied, ...incoming], [base.sha, head], message);
    this.refs.set(branch, sha);
    return { kind: "merged", sha, tree: this.commits.get(sha)!.tree };
  }

  async createCommit(tree: string, parents: string[], message: string) {
    const parent = this.commits.get(parents[0]!)!;
    if (this.trees.has(tree))
      return this.store([...parent.applied, `tree:${tree}`], parents, message);
    // Its parent's tree, or the tree of a commit made earlier, like the merge it squashes.
    const same =
      parent.tree === tree ? parent : [...this.commits.values()].find((c) => c.tree === tree);
    if (!same) throw new Error("fake only supports reusing a known tree");
    return this.store(same.applied, parents, message);
  }

  async createTree(base: string, entries: TreeEntry[]) {
    const sha = hash(`tree:${base}:${JSON.stringify(entries)}`);
    this.trees.set(sha, { base, entries });
    return sha;
  }

  async updateBranch(name: string, sha: string) {
    const pull = [...this.pulls.values()].find((p) => this.headRef(p) === name)!;
    if (this.updateRefusal === "moved") pull.head = hash(`pushed meanwhile:${pull.head}`);
    if (this.updateRefusal) throw new GitHubError(422, `git/refs/heads/${name}`, "refused");
    const ancestors = new Set<string>();
    for (const queue = [sha]; queue.length;) {
      const next = queue.pop()!;
      if (ancestors.has(next)) continue;
      ancestors.add(next);
      queue.push(...(this.commits.get(next)?.parents ?? []));
    }
    if (!ancestors.has(pull.head)) throw new GitHubError(422, `git/refs/heads/${name}`, "not ff");
    this.branchUpdates.push({ name, sha });
    pull.head = sha;
    pull.green = false;
  }

  async mergePull(
    number: number,
    input: { sha: string; method: "squash" | "merge"; title?: string; message: string },
  ) {
    const pull = this.pulls.get(number)!;
    if (pull.head !== input.sha) throw new Error("head changed");
    const main = this.commits.get(this.refs.get("main")!)!;
    const parents = input.method === "merge" ? [main.sha, pull.head] : [main.sha];
    const message = `${input.title ?? `Merge pull request #${number}`}\n\n${input.message}`;
    const sha = this.store(
      [...main.applied, this.content(pull.head), ...this.landedExtra],
      parents,
      message,
    );
    this.refs.set("main", sha);
    pull.merged = sha;
    this.log.push(`merge #${number} ${input.method} ${input.title ?? ""}`.trim());
    return sha;
  }

  async cancelRun(id: number) {
    this.log.push(`cancel ${id}`);
  }

  async rerunFailedJobs(id: number) {
    if (this.rerunRefusals.has(id)) throw refusedRerun(`actions/runs/${id}/rerun-failed-jobs`);
    this.log.push(`rerun ${id}`);
  }

  /**
   * Runs GitHub will not rerun: only their failed jobs (a run that failed
   * before any job started), or not at all.
   */
  rerunRefusals = new Map<number, "failed jobs" | "all">();

  async rerunAll(id: number) {
    if (this.rerunRefusals.get(id) === "all") throw refusedRerun(`actions/runs/${id}/rerun`);
    this.log.push(`rerun all ${id}`);
  }

  /** Failed job names by run id; a run id missing here makes the lookup fail. */
  failedJobNames = new Map<number, string[]>();

  async failedJobs(runId: number) {
    const names = this.failedJobNames.get(runId);
    if (!names) throw new GitHubError(404, `actions/runs/${runId}/jobs`, "not found");
    return names;
  }

  /** Jobs of each run's latest attempt by run id; a run missing here has some. */
  jobCounts = new Map<number, number>();
  /** Each run attempt's state, keyed "run/attempt". */
  attempts = new Map<string, { status: string; conclusion: string | null }>();

  async jobCount(runId: number) {
    this.log.push(`jobs ${runId}`);
    return this.jobCounts.get(runId) ?? 1;
  }

  async runAttempt(runId: number, attempt: number) {
    const state = this.attempts.get(`${runId}/${attempt}`);
    if (!state)
      throw new GitHubError(404, `actions/runs/${runId}/attempts/${attempt}`, "not found");
    return state;
  }

  async comment(number: number, body: string) {
    if (this.commentFailure) throw this.commentFailure;
    this.comments.push({ number, body });
  }

  async commentBodies(number: number, since: number) {
    this.commentLookups.push(since);
    return this.comments.filter((c) => c.number === number).map((c) => c.body);
  }

  async removeLabel(number: number, label: string) {
    if (label === IN_BATCH_LABEL && this.labelsFail) throw new Error("labels are down");
    const pull = this.pulls.get(number)!;
    pull.labels = pull.labels.filter((l) => l !== label);
  }

  async addLabel(number: number, label: string) {
    if (this.labelsFail) throw new Error("labels are down");
    const pull = this.pulls.get(number)!;
    if (!pull.labels.includes(label)) pull.labels.push(label);
  }

  async ensureLabel(label: string) {
    if (this.labelsFail) throw new Error("labels are down");
    if (!this.createdLabels.includes(label)) this.createdLabels.push(label);
  }

  async labelled(label: string) {
    return [...this.pulls.values()].filter((p) => p.labels.includes(label)).map((p) => p.number);
  }

  /** PRs carrying the in-batch label, in number order. */
  marked() {
    return [...this.pulls.values()]
      .filter((p) => p.labels.includes(IN_BATCH_LABEL))
      .map((p) => p.number)
      .sort((a, b) => a - b);
  }

  async disableAutoMerge() {}

  /** The single batch branch and its manifest. */
  batch() {
    const entries = [...this.refs].filter(([name]) => name.startsWith("batch/"));
    expect(entries).toHaveLength(1);
    const [name, sha] = entries[0]!;
    return { name, sha, manifest: parseManifest(this.commits.get(sha)!.message)! };
  }

  finishCi(sha: string, conclusion: string, attempt = 1, failedJobs: string[] = []) {
    this.failedJobNames.set(42, failedJobs);
    this.runsBySha.set(sha, [
      {
        id: 42,
        workflow: CI_WORKFLOW,
        status: "completed",
        conclusion,
        attempt,
        url: "https://github.com/o/r/actions/runs/42",
      },
    ]);
  }
}

let ids = 0;
const options = () => ({
  settings: DEFAULT_SETTINGS,
  now: () => NOW,
  log: () => {},
  randomId: () => (++ids).toString(16).padStart(12, "0"),
  deadline: NOW,
  sleep: async () => {},
});

describe("a batcher pass", () => {
  test("builds one candidate, then lands each PR as its own squash commit", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    gh.addPull(2);
    gh.addPull(3, { files: [".github/workflows/ci.yml"] });
    const base = await gh.mainSha();

    await run(gh, options());
    const built = gh.batch();
    expect(built.manifest.base).toBe(base);
    expect(built.manifest.members.map((m) => m.number)).toEqual([1, 2]);
    expect(gh.commits.get(built.sha)!.tree).toBe(built.manifest.members[1]!.tree);
    expect([...gh.refs.keys()].some((name) => name.startsWith("batch-build/"))).toBe(false);

    // Nothing to do while CI runs.
    await run(gh, options());
    expect(gh.batch().sha).toBe(built.sha);

    gh.finishCi(built.sha, "success");
    await run(gh, options());
    expect(gh.log.filter((l) => l.startsWith("merge"))).toEqual([
      "merge #1 squash Change 1 (#1)",
      "merge #2 squash Change 2 (#2)",
    ]);
    const main = gh.commits.get(await gh.mainSha())!;
    expect(main.tree).toBe(built.manifest.members[1]!.tree);
    expect(main.parents).toHaveLength(1);
    expect(main.message).toBe(`Change 2 (#2)\n\nBatch: ${built.manifest.id}`);

    // The CI change was held back and now runs alone.
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([3]);
  });

  test("a Version PR lands as a true merge", async () => {
    const gh = new FakeGitHub();
    gh.addPull(5, { title: "Version" });
    await run(gh, options());
    const built = gh.batch();
    expect(built.manifest.members[0]).toMatchObject({ number: 5, version: true });
    gh.finishCi(built.sha, "success");
    await run(gh, options());
    expect(gh.log).toContain("merge #5 merge");
    expect(gh.commits.get(await gh.mainSha())!.parents).toHaveLength(2);
  });

  test("a queued Version PR holds main: the batch in flight lands, then only the Version PR", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    await run(gh, options());
    const inFlight = gh.batch();

    // Queued while #1's batch runs, with its PR CI still running.
    gh.addPull(5, { title: "Version", green: false });
    gh.addPull(2, { labels: [QUEUE_LABEL, PRIORITY_LABEL] });
    gh.addPull(3, { files: [".github/workflows/ci.yml"] });
    gh.addPull(4);
    await run(gh, options());
    expect(gh.batch().sha).toBe(inFlight.sha);

    gh.finishCi(inFlight.sha, "success");
    await run(gh, options());
    expect(gh.pulls.get(1)!.merged).toBeDefined();
    const frozen = await gh.mainSha();
    // Nothing else builds: not the priority PR, the CI change or the others.
    expect([...gh.refs.keys()].filter((name) => name.startsWith("batch/"))).toEqual([]);
    await run(gh, options());
    expect(await gh.mainSha()).toBe(frozen);
    // Announced once for this head, looked up from the head's own time.
    expect(gh.comments).toEqual([
      { number: 5, body: expect.stringContaining("holding main for this Version PR") },
    ]);
    expect(gh.comments[0]!.body).toContain("remove the queue-ready label");
    // A day early, as a commit's date may run ahead of GitHub's clock.
    expect(new Set(gh.commentLookups)).toEqual(new Set([NOW - 600_000 - 24 * 60 * 60_000]));

    gh.pulls.get(5)!.green = true;
    await run(gh, options());
    const version = gh.batch();
    expect(version.manifest.base).toBe(frozen);
    expect(version.manifest.members.map((m) => m.number)).toEqual([5]);

    gh.finishCi(version.sha, "success");
    await run(gh, options());
    expect(gh.log).toContain("merge #5 merge");
    // Normal batching resumes, priority first, filled with the ready PRs; the
    // CI change runs alone after.
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([2, 4]);
  });

  test("a Version PR whose PR CI failed leaves the queue and stops holding it", async () => {
    const gh = new FakeGitHub();
    gh.addPull(5, { title: "Version", ciFailed: true });
    gh.addPull(1);
    await run(gh, options());
    expect(gh.pulls.get(5)!.labels).not.toContain(QUEUE_LABEL);
    expect(gh.comments).toEqual([
      { number: 5, body: expect.stringContaining("its PR CI failed on its current head") },
    ]);
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([1]);
  });

  test("a Version PR main overtook keeps holding, is asked once to regenerate, then lands", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1, { files: ["packages/sdk/package.json"] });
    await run(gh, options());
    const inFlight = gh.batch();
    gh.addPull(5, {
      title: "Version",
      files: ["packages/sdk/package.json", "packages/sdk/CHANGELOG.md"],
    });
    gh.addPull(2);
    gh.finishCi(inFlight.sha, "success");
    await run(gh, options());
    const frozen = await gh.mainSha();
    expect([...gh.refs.keys()].filter((name) => name.startsWith("batch/"))).toEqual([]);
    expect(gh.pulls.get(5)!.labels).toContain(QUEUE_LABEL);
    expect(gh.comments).toHaveLength(1);
    expect(gh.comments[0]!.body).toContain("Run the Open Version PR workflow");
    await run(gh, options());
    expect(gh.comments).toHaveLength(1);
    expect(await gh.mainSha()).toBe(frozen);

    // Open Version PR regenerates it from the frozen main; it keeps its label.
    const content = hash("version regenerated");
    const regenerated = gh.store(
      [...gh.commits.get(frozen)!.applied, content],
      [frozen],
      "chore: version packages",
    );
    gh.sameContent.set(regenerated, content);
    gh.pulls.get(5)!.head = regenerated;
    await run(gh, options());
    const version = gh.batch();
    expect(version.manifest.base).toBe(frozen);
    expect(version.manifest.members).toEqual([
      expect.objectContaining({ number: 5, head: regenerated }),
    ]);
  });

  test("a Version PR that conflicts with main is held for a regenerate, never ejected", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    await run(gh, options());
    const inFlight = gh.batch();
    gh.addPull(5, { title: "Version" });
    // GitHub has not yet seen the conflict #1 brings: the build's own merge finds it.
    gh.conflicts.push([gh.pulls.get(5)!.head, gh.pulls.get(1)!.head]);
    gh.addPull(2);
    gh.finishCi(inFlight.sha, "success");
    await run(gh, options());
    expect(gh.pulls.get(1)!.merged).toBeDefined();
    const frozen = await gh.mainSha();
    expect([...gh.refs.keys()].filter((name) => name.startsWith("batch/"))).toEqual([]);
    expect(gh.pulls.get(5)!.labels).toContain(QUEUE_LABEL);

    // Each later pass skips it again; it is never ejected.
    await run(gh, options());
    expect(await gh.mainSha()).toBe(frozen);
    expect(gh.pulls.get(5)!.labels).toContain(QUEUE_LABEL);
    expect(gh.comments).toEqual([]);
  });

  test("a Version PR GitHub marks conflicting is held for a regenerate, never ejected", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1, { files: ["packages/sdk/package.json"] });
    await run(gh, options());
    const inFlight = gh.batch();
    // A real conflict: both change the same file.
    gh.addPull(5, {
      title: "Version",
      files: ["packages/sdk/package.json"],
      mergeable: "CONFLICTING",
    });
    gh.conflicts.push([gh.pulls.get(5)!.head, gh.pulls.get(1)!.head]);
    gh.finishCi(inFlight.sha, "success");
    await run(gh, options());
    await run(gh, options());
    const frozen = await gh.mainSha();
    expect(gh.pulls.get(1)!.merged).toBeDefined();
    expect([...gh.refs.keys()].filter((name) => name.startsWith("batch/"))).toEqual([]);
    expect(gh.pulls.get(5)!.labels).toContain(QUEUE_LABEL);
    expect(gh.comments).toEqual([
      { number: 5, body: expect.stringContaining("Run the Open Version PR workflow") },
    ]);
    expect(gh.comments[0]!.body).not.toContain("Merge main into the branch");
    await run(gh, options());
    expect(await gh.mainSha()).toBe(frozen);
    expect(gh.comments).toHaveLength(1);
  });

  test("a cancelled PR CI run holds a Version PR until the hour is up, then it leaves", async () => {
    const gh = new FakeGitHub();
    gh.addPull(5, { title: "Version", green: false, ci: "cancelled" });
    gh.addPull(1);
    await run(gh, options());
    expect(gh.pulls.get(5)!.labels).toContain(QUEUE_LABEL);
    expect([...gh.refs.keys()].filter((name) => name.startsWith("batch/"))).toEqual([]);

    // An hour after it was queued and pushed, with no run passing or running.
    await run(gh, { ...options(), now: () => NOW + 3_600_000 });
    expect(gh.pulls.get(5)!.labels).not.toContain(QUEUE_LABEL);
    expect(gh.comments.at(-1)).toEqual({
      number: 5,
      body: expect.stringContaining("no PR CI run has passed or is running on its current head"),
    });
    // Normal batching resumes.
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([1]);
  });

  test("a running PR CI keeps holding past the hour; a timed-out one leaves at once", async () => {
    const gh = new FakeGitHub();
    gh.addPull(5, { title: "Version", green: false, ci: "running" });
    gh.addPull(1);
    await run(gh, { ...options(), now: () => NOW + 7_200_000 });
    expect(gh.pulls.get(5)!.labels).toContain(QUEUE_LABEL);
    expect([...gh.refs.keys()].filter((name) => name.startsWith("batch/"))).toEqual([]);

    gh.pulls.get(5)!.ci = "timed_out";
    await run(gh, options());
    expect(gh.pulls.get(5)!.labels).not.toContain(QUEUE_LABEL);
    expect(gh.comments.at(-1)!.body).toContain("its PR CI failed on its current head");
  });

  test("a Version PR with more files than compare lists is checked by its own file list", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1, { files: ["packages/sdk/package.json"] });
    await run(gh, options());
    const inFlight = gh.batch();
    gh.addPull(5, { title: "Version", files: [".changeset/a.md", "packages/cli/package.json"] });
    gh.tooManyFiles.add(gh.pulls.get(5)!.head);
    gh.finishCi(inFlight.sha, "success");
    await run(gh, options());
    // Main changed none of its files, so it builds instead of waiting for a regenerate.
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([5]);
    expect(gh.comments).toEqual([]);
  });

  test("a Version PR built in the same pass as a bisection carries its remaining half", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    gh.addPull(2);
    await run(gh, options());
    const first = gh.batch();
    gh.finishCi(first.sha, "failure");
    await run(gh, options());
    gh.finishCi(first.sha, "failure", 2);
    await run(gh, options());
    const half = gh.batch();
    expect(half.manifest.pending).toEqual([[2]]);

    gh.addPull(5, { title: "Version" });
    gh.finishCi(half.sha, "success");
    await run(gh, options());
    expect(gh.pulls.get(1)!.merged).toBeDefined();
    // The Version PR builds alone and carries the remaining half.
    const version = gh.batch();
    expect(version.manifest.members.map((m) => m.number)).toEqual([5]);
    expect(version.manifest.pending).toEqual([[2]]);
    gh.finishCi(version.sha, "success");
    await run(gh, options());
    expect(gh.log).toContain("merge #5 merge");
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([2]);
  });

  test("retries flaky jobs, then bisects and ejects the culprit", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    gh.addPull(2);
    await run(gh, options());
    const first = gh.batch();
    gh.finishCi(first.sha, "failure");
    await run(gh, options());
    expect(gh.log).toContain("rerun 42");

    gh.finishCi(first.sha, "failure", 2);
    await run(gh, options());
    const half = gh.batch();
    expect(half.manifest.members.map((m) => m.number)).toEqual([1]);
    expect(half.manifest.pending).toEqual([[2]]);

    gh.finishCi(half.sha, "failure", 2);
    await run(gh, options());
    expect(gh.comments.at(-1)).toMatchObject({ number: 1 });
    expect(gh.pulls.get(1)!.labels).not.toContain(QUEUE_LABEL);
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([2]);
  });

  test("a bisected group failing only in jobs its batch failed after a retry is split at once; one PR is still retried", async () => {
    const SHARD = "Unit tests (shard 3/12)";
    const UNIT = "Typecheck and unit tests";
    const gh = new FakeGitHub();
    for (const number of [1, 2, 3, 4]) gh.addPull(number);
    await run(gh, options());
    const first = gh.batch();
    expect(first.manifest.blame).toBeUndefined();
    gh.finishCi(first.sha, "failure", 1, [UNIT, SHARD]);
    await run(gh, options());
    gh.finishCi(first.sha, "failure", 2, [UNIT, SHARD]);
    await run(gh, options());
    const reruns = () => gh.log.filter((line) => line.startsWith("rerun")).length;
    expect(reruns()).toBe(1);

    const half = gh.batch();
    expect(half.manifest.members.map((m) => m.number)).toEqual([1, 2]);
    expect(half.manifest.blame).toEqual([UNIT, SHARD].sort());
    gh.finishCi(half.sha, "failure", 1, [UNIT, SHARD]);
    await run(gh, options());
    // Split without the retry that would only have failed again.
    expect(reruns()).toBe(1);
    const single = gh.batch();
    expect(single.manifest.members.map((m) => m.number)).toEqual([1]);
    expect(single.manifest.pending).toEqual([[2], [3, 4]]);
    expect(single.manifest.blame).toEqual([UNIT, SHARD].sort());

    // A single PR is never ejected without its retry.
    gh.finishCi(single.sha, "failure", 1, [UNIT, SHARD]);
    await run(gh, options());
    expect(reruns()).toBe(2);
    expect(gh.pulls.get(1)!.labels).toContain(QUEUE_LABEL);
    gh.finishCi(single.sha, "failure", 2, [UNIT, SHARD]);
    await run(gh, options());
    expect(gh.pulls.get(1)!.labels).not.toContain(QUEUE_LABEL);
    // With what broke the batch found, the groups it split off are retested
    // together, without the bisection's blame.
    const rest = gh.batch();
    expect(rest.manifest.members.map((m) => m.number)).toEqual([2, 3, 4]);
    expect(rest.manifest.pending).toEqual([]);
    expect(rest.manifest.blame).toBeUndefined();
  });

  test("a run that failed before any job started, so GitHub will not rerun its failed jobs, runs again in full", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    gh.addPull(2);
    await run(gh, options());
    const first = gh.batch();
    gh.finishCi(first.sha, "failure", 1, []);
    gh.rerunRefusals.set(42, "failed jobs");
    await run(gh, options());
    expect(gh.log).toContain("rerun all 42");
    expect(gh.batch().sha).toBe(first.sha);
  });

  test("a run GitHub will not run again at all fails its batch instead of stopping every pass", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    gh.addPull(2);
    await run(gh, options());
    const first = gh.batch();
    gh.finishCi(first.sha, "failure", 1, []);
    gh.rerunRefusals.set(42, "all");
    // The pass completes and bisects the batch as after a failed retry.
    await run(gh, options());
    expect(gh.log.filter((line) => line.startsWith("rerun"))).toEqual([]);
    const half = gh.batch();
    expect(half.manifest.members.map((m) => m.number)).toEqual([1]);
    expect(half.manifest.pending).toEqual([[2]]);

    // A single PR is ejected on a run GitHub will not run again, like after its retry.
    gh.finishCi(half.sha, "failure", 1, []);
    await run(gh, options());
    expect(gh.comments.at(-1)).toMatchObject({ number: 1 });
    expect(gh.comments.at(-1)!.body).toContain("GitHub will not run it again");
    expect(gh.pulls.get(1)!.labels).not.toContain(QUEUE_LABEL);
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([2]);
  });

  test("a run GitHub will not run again fails its batch at once, also when another run was retried", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    gh.addPull(2);
    await run(gh, options());
    const first = gh.batch();
    gh.finishCi(first.sha, "failure", 1, ["Typecheck and unit tests"]);
    const posture = {
      id: 43,
      workflow: ".github/workflows/runtime-posture-compatibility.yml",
      status: "completed",
      conclusion: "failure",
      attempt: 1,
      url: "https://github.com/o/r/actions/runs/43",
    };
    gh.runsBySha.get(first.sha)!.push(posture);
    gh.failedJobNames.set(43, []);
    gh.rerunRefusals.set(43, "all");
    await run(gh, options());
    expect(gh.log).toContain("rerun 42");
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([1]);
  });

  /** A run GitHub has left queued since `minutes` ago, showing `attempt`. */
  const queuedRun = (id: number, minutes: number, attempt = 1) => ({
    id,
    workflow: ".github/workflows/runtime-posture-compatibility.yml",
    status: "queued",
    conclusion: null,
    attempt,
    url: `https://github.com/o/r/actions/runs/${id}`,
    updatedAt: NOW - minutes * 60_000,
  });

  test("a retry GitHub accepted but never started fails its batch on the attempt before it instead of holding the queue", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    gh.addPull(2);
    await run(gh, options());
    const first = gh.batch();
    // CI failed also after its retry. The other run's retry was accepted but
    // GitHub never started it: queued, no jobs, still showing attempt 1,
    // which failed.
    gh.finishCi(first.sha, "failure", 2, ["Typecheck and unit tests"]);
    gh.runsBySha.get(first.sha)!.push(queuedRun(43, 80));
    gh.jobCounts.set(43, 0);
    gh.attempts.set("43/1", { status: "completed", conclusion: "failure" });
    gh.failedJobNames.set(43, ["Runtime posture compatibility"]);
    await run(gh, options());
    expect(gh.log.filter((line) => line.startsWith("rerun"))).toEqual([]);
    const half = gh.batch();
    expect(half.name).not.toBe(first.name);
    expect(half.manifest.members.map((m) => m.number)).toEqual([1]);
    expect(half.manifest.pending).toEqual([[2]]);
    expect(half.manifest.blame).toEqual(
      ["Runtime posture compatibility", "Typecheck and unit tests"].sort(),
    );
  });

  test("a run GitHub never started at all builds its batch again", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    gh.addPull(2);
    await run(gh, options());
    const first = gh.batch();
    gh.finishCi(first.sha, "success");
    gh.runsBySha.get(first.sha)!.push(queuedRun(43, 15));
    gh.jobCounts.set(43, 0);
    gh.attempts.set("43/1", { status: "queued", conclusion: null });
    await run(gh, options());
    const again = gh.batch();
    expect(again.name).not.toBe(first.name);
    expect(again.manifest.members.map((m) => m.number)).toEqual([1, 2]);
    expect(again.manifest.pending).toEqual([]);
    expect(gh.pulls.get(1)!.labels).toContain(QUEUE_LABEL);
  });

  test("a queued run with jobs waiting for a runner, or one queued only briefly, is still waited for", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    await run(gh, options());
    const first = gh.batch();
    gh.finishCi(first.sha, "success");
    // Long queued, but its jobs exist: it waits for a runner.
    gh.runsBySha.get(first.sha)!.push(queuedRun(43, 80));
    // Queued without jobs only since a moment ago: GitHub is still starting it.
    gh.runsBySha.get(first.sha)!.push(queuedRun(44, 2));
    gh.jobCounts.set(44, 0);
    await run(gh, options());
    expect(gh.batch().name).toBe(first.name);
    expect(gh.log).toContain("jobs 43");
    expect(gh.log).not.toContain("jobs 44");
  });

  test("other errors from a rerun still stop the pass", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    await run(gh, options());
    gh.finishCi(gh.batch().sha, "failure", 1, []);
    gh.rerunFailedJobs = async () => {
      throw new GitHubError(
        403,
        "actions/runs/42/rerun-failed-jobs",
        '{"message":"Resource not accessible by integration"}',
      );
    };
    await expect(run(gh, options())).rejects.toThrow("Resource not accessible");
  });

  test("a bisected group failing in another job, or in jobs GitHub cannot list, is retried", async () => {
    for (const failure of ["another job", "unlisted"] as const) {
      const gh = new FakeGitHub();
      for (const number of [1, 2, 3, 4]) gh.addPull(number);
      await run(gh, options());
      const first = gh.batch();
      gh.finishCi(first.sha, "failure", 1, ["Unit tests (shard 3/12)"]);
      await run(gh, options());
      gh.finishCi(first.sha, "failure", 2, ["Unit tests (shard 3/12)"]);
      await run(gh, options());
      const half = gh.batch();
      gh.finishCi(half.sha, "failure", 1, ["Real-service and recovery tests"]);
      if (failure === "unlisted") gh.failedJobNames.delete(42);
      await run(gh, options());
      expect(gh.log.filter((line) => line.startsWith("rerun"))).toHaveLength(2);
      expect(gh.batch().sha).toBe(half.sha);
    }
  });

  test("defers a PR that conflicts with an earlier one in the same batch", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    gh.addPull(2);
    gh.addPull(3);
    gh.conflicts.push([gh.pulls.get(1)!.head, gh.pulls.get(2)!.head]);
    await run(gh, options());
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([1, 3]);
    expect(gh.pulls.get(2)!.labels).toContain(QUEUE_LABEL);
  });

  test("a head told it conflicts stays skipped until GitHub knows that it no longer does", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1, { mergeable: "CONFLICTING" });
    gh.addPull(2, { files: [".github/workflows/ci.yml"] });
    gh.addPull(3);
    gh.comments.push({
      number: 1,
      body: `<!-- merge-batcher:conflict ${gh.pulls.get(1)!.head} -->`,
    });
    // Main moved, so GitHub has not worked it out again yet.
    gh.pulls.get(1)!.mergeable = "UNKNOWN";
    await run(gh, options());
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([2]);
    gh.finishCi(gh.batch().sha, "success");
    await run(gh, options());
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([3]);
    expect(gh.comments).toHaveLength(1);
    expect(gh.dispatches).toEqual([]);

    // A clear answer for the same head brings it back.
    gh.finishCi(gh.batch().sha, "success");
    gh.pulls.get(1)!.mergeable = "MERGEABLE";
    await run(gh, options());
    const rejoined = gh.batch();
    expect(rejoined.manifest.members.map((m) => m.number)).toEqual([1]);

    // In a running batch, not knowing for a moment does not cancel it, also
    // when its label could not be written.
    gh.pulls.get(1)!.mergeable = "UNKNOWN";
    gh.pulls.get(1)!.labels = [QUEUE_LABEL];
    await run(gh, options());
    expect(gh.batch().name).toBe(rejoined.name);
    gh.finishCi(rejoined.sha, "success");
    await run(gh, options());
    expect(gh.pulls.get(1)!.merged).toBeDefined();
    expect(gh.comments).toHaveLength(1);
  });

  test("a new head of a PR told it conflicts is batched while GitHub does not know yet", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1, { mergeable: "UNKNOWN" });
    gh.comments.push({ number: 1, body: `<!-- merge-batcher:conflict ${hash("old head")} -->` });
    await run(gh, options());
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([1]);
  });

  test("a first PR that turns out to conflict lets the ones behind it go on in the same pass", async () => {
    for (const mergeable of ["MERGEABLE", "UNKNOWN"] as const) {
      const gh = new FakeGitHub();
      gh.addPull(9, { labels: [] });
      const landed = gh.store([gh.pulls.get(9)!.head], [await gh.mainSha()], "Change 9 (#9)");
      gh.refs.set("main", landed);
      gh.pulls.get(9)!.merged = landed;
      gh.addPull(1, { mergeable });
      gh.addPull(2, { files: ["scripts/ci/x.ts"] });
      gh.conflicts.push([gh.pulls.get(1)!.head, gh.pulls.get(9)!.head]);
      await run(gh, options());
      expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([2]);
      // Told only when GitHub was sure: once it knows, the batcher first tries
      // to regenerate what conflicts, which it never does for a head it told.
      expect(gh.comments.map((c) => c.number)).toEqual(mergeable === "MERGEABLE" ? [1] : []);
      gh.pulls.get(1)!.mergeable = "CONFLICTING";
      await run(gh, options());
      expect(gh.dispatches.map((d) => d.pull)).toEqual(mergeable === "MERGEABLE" ? [] : [1]);
    }
  });

  test("a PR from a fork leaves the queue with one comment saying how it lands", async () => {
    const gh = new FakeGitHub();
    // Also when its branch is named like the Version PR's, which holds the queue.
    gh.addPull(1, { fork: true, headRef: "changeset-release/main" });
    gh.addPull(2);
    await run(gh, options());
    await run(gh, options());
    expect(gh.pulls.get(1)!.labels).toEqual([]);
    expect(gh.comments).toEqual([
      { number: 1, body: expect.stringContaining("its branch is in a fork") },
    ]);
    expect(gh.comments[0]!.body).toContain("pushing the same commits to a branch here");
    expect(gh.comments[0]!.body).not.toContain("Fix it");
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([2]);
  });

  test("a squash credits the others who wrote the PR's commits, read before anything lands", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    gh.addPull(2, { coAuthors: ["Ada <ada@example.com>", "Bo <bo@example.com>"] });
    await run(gh, options());
    const { sha, manifest } = gh.batch();
    gh.finishCi(sha, "success");
    await run(gh, options());
    expect(gh.commits.get(gh.pulls.get(1)!.merged!)!.message).toBe(
      `Change 1 (#1)\n\nBatch: ${manifest.id}`,
    );
    expect(gh.commits.get(gh.pulls.get(2)!.merged!)!.message).toBe(
      `Change 2 (#2)\n\nBatch: ${manifest.id}\n\nCo-authored-by: Ada <ada@example.com>\nCo-authored-by: Bo <bo@example.com>`,
    );
    expect(
      gh.log.filter((line) => /^(co-authors|merge)/.test(line)).map((l) => l.split(" #")[0]),
    ).toEqual(["co-authors", "co-authors", "merge", "merge"]);
  });

  test("moves a PR's migration off a number main already uses, and keeps equal numbers apart", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1, { files: ["packages/db/drizzle/0007_a.sql"], labels: [] });
    const landed = gh.store([gh.pulls.get(1)!.head], [await gh.mainSha()], "Change 1 (#1)");
    gh.refs.set("main", landed);
    gh.pulls.get(1)!.merged = landed;
    gh.addPull(2, {
      files: [
        "packages/db/drizzle/0007_b.sql",
        "packages/db/test/migration-0007-b.test.ts",
        "packages/db/src/b.ts",
      ],
    });
    gh.headCommit(2);
    gh.texts.set("packages/db/drizzle/0007_b.sql", "-- 0007: add b\ncreate table b ();\n");
    gh.texts.set("packages/db/test/migration-0007-b.test.ts", 'const file = "0007_b.sql";\n');
    gh.texts.set("packages/db/src/b.ts", "export const b = 1;\n");
    gh.addPull(3, { files: ["packages/db/drizzle/0008_c.sql"] });
    gh.addPull(4, { files: ["packages/db/drizzle/0008_d.sql"] });
    gh.addPull(5);
    const head = gh.pulls.get(2)!.head;

    await run(gh, options());
    // #2 stays queued on a new head: main merged in, its migration moved above
    // every number main and the other queued PRs use.
    expect(gh.pulls.get(2)!.labels).toContain(QUEUE_LABEL);
    expect(gh.branchUpdates).toHaveLength(1);
    const moved = gh.commits.get(gh.pulls.get(2)!.head)!;
    const merge = gh.commits.get(moved.parents[0]!)!;
    expect(merge.parents).toEqual([head, landed]);
    const tree = [...gh.trees.values()][0]!;
    expect(tree.base).toBe(merge.tree);
    expect(tree.entries).toEqual([
      { path: "packages/db/drizzle/0007_b.sql", mode: "100644", sha: null },
      {
        path: "packages/db/drizzle/0009_b.sql",
        mode: "100644",
        content: "-- 0009: add b\ncreate table b ();\n",
      },
      { path: "packages/db/test/migration-0007-b.test.ts", mode: "100644", sha: null },
      {
        path: "packages/db/test/migration-0009-b.test.ts",
        mode: "100644",
        content: 'const file = "0009_b.sql";\n',
      },
    ]);
    expect(gh.comments).toEqual([
      {
        number: 2,
        body: expect.stringContaining("moved `0007_b.sql` to `0009_b.sql`"),
      },
    ]);
    expect([...gh.refs.keys()].some((name) => name.startsWith("batch-build/"))).toBe(false);
    // #4 adds the same number as #3, so it waits for the next batch.
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([3, 5]);
    expect(gh.pulls.get(4)!.labels).toContain(QUEUE_LABEL);
  });

  test("rewrites the PR's own bare mention of a moved migration's number, never main's", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1, { files: ["packages/db/drizzle/0007_a.sql"], labels: [] });
    const landed = gh.store([gh.pulls.get(1)!.head], [await gh.mainSha()], "Change 1 (#1)");
    gh.refs.set("main", landed);
    gh.pulls.get(1)!.merged = landed;
    gh.addPull(2, { files: ["packages/db/drizzle/0007_b.sql", "docs/b.md"] });
    gh.headCommit(2);
    gh.texts.set("packages/db/drizzle/0007_b.sql", "create table b ();\n");
    gh.texts.set("docs/b.md", "Migration 0007 adds a.\nMigration 0007 adds b.\n");
    // Main's docs/b.md has only its own line, naming main's 0007.
    gh.textsAt.set(landed, new Map([["docs/b.md", "Migration 0007 adds a.\n"]]));

    await run(gh, options());
    expect(gh.branchUpdates).toHaveLength(1);
    expect(gh.pulls.get(2)!.labels).toContain(QUEUE_LABEL);
    expect([...gh.trees.values()][0]!.entries).toContainEqual({
      path: "docs/b.md",
      mode: "100644",
      content: "Migration 0007 adds a.\nMigration 0008 adds b.\n",
    });
  });

  test("ejects with the manual command when a moved migration's number is named ambiguously", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1, { files: ["packages/db/drizzle/0007_a.sql"], labels: [] });
    const landed = gh.store([gh.pulls.get(1)!.head], [await gh.mainSha()], "Change 1 (#1)");
    gh.refs.set("main", landed);
    gh.pulls.get(1)!.merged = landed;
    gh.addPull(2, { files: ["packages/db/drizzle/0007_b.sql", "docs/b.md"] });
    // The PR merged main after main took 0007, so its 0007 may mean either.
    const head = gh.pulls.get(2)!.head;
    gh.commits.set(head, {
      sha: head,
      tree: hash(`tree:${head}`),
      message: "head 2",
      date: NOW,
      applied: [gh.pulls.get(1)!.head, head],
      parents: [landed],
    });
    gh.texts.set("packages/db/drizzle/0007_b.sql", "create table b ();\n");
    gh.texts.set("docs/b.md", "Migration 0007 adds b.\n");
    gh.textsAt.set(landed, new Map());

    await run(gh, options());
    expect(gh.branchUpdates).toEqual([]);
    expect(gh.pulls.get(2)!.labels).not.toContain(QUEUE_LABEL);
    expect(gh.comments).toEqual([
      {
        number: 2,
        body: expect.stringContaining(
          "`docs/b.md` mentions 0007 without naming `0007_b`, so the batcher cannot tell which migration it means. Merge main into the branch and move it to the next free number: `bun scripts/renumber-migration.ts 0007_b --next`.",
        ),
      },
    ]);
  });

  /** Main lands 0007_a. */
  async function mainTakes0007(gh: FakeGitHub) {
    gh.addPull(1, { files: ["packages/db/drizzle/0007_a.sql"], labels: [] });
    const landed = gh.store([gh.pulls.get(1)!.head], [await gh.mainSha()], "Change 1 (#1)");
    gh.refs.set("main", landed);
    gh.pulls.get(1)!.merged = landed;
  }
  /** A queued PR that adds 0007_<slug>. */
  function addsMigration0007(gh: FakeGitHub, number: number, slug: string, extra = {}) {
    const path = `packages/db/drizzle/0007_${slug}.sql`;
    gh.addPull(number, { files: [path], ...extra });
    gh.headCommit(number);
    gh.texts.set(path, `create table ${slug} ();\n`);
  }

  test("PRs moved in one pass get different numbers, planned at the merged commit", async () => {
    const gh = new FakeGitHub();
    await mainTakes0007(gh);
    addsMigration0007(gh, 2, "b");
    addsMigration0007(gh, 3, "c");
    const main = await gh.mainSha();
    const heads = [gh.pulls.get(2)!.head, gh.pulls.get(3)!.head];
    await run(gh, options());
    expect(gh.branchUpdates).toHaveLength(2);
    expect(gh.comments.map((c) => /to `(\d+)_/.exec(c.body)?.[1])).toEqual(["0008", "0009"]);
    // Files and the migration list are read where main is merged in, main's
    // copies on main and the list where the PR branched; never at the PR head.
    const merges = gh.branchUpdates.map((update) => gh.commits.get(update.sha)!.parents[0]!);
    expect(gh.reads.length).toBeGreaterThan(0);
    for (const ref of gh.reads) expect([...merges, main, gh.root]).toContain(ref);
    for (const head of heads) expect(gh.reads).not.toContain(head);
  });

  test("a branch GitHub will not update ejects the PR; one that just moved waits", async () => {
    for (const refusal of ["refused", "moved"] as const) {
      const gh = new FakeGitHub();
      await mainTakes0007(gh);
      addsMigration0007(gh, 2, "b");
      gh.updateRefusal = refusal;
      await run(gh, options());
      expect(gh.branchUpdates).toEqual([]);
      // The branch is looked up by its exact name, never as a prefix.
      expect(gh.headLookups).toEqual(["branch-2"]);
      expect(gh.pulls.get(2)!.labels.includes(QUEUE_LABEL)).toBe(refusal === "moved");
      if (refusal === "refused")
        expect(gh.comments[0]!.body).toContain("GitHub refused to update its branch.");
      else expect(gh.comments).toEqual([]);
      expect([...gh.refs.keys()].some((name) => name.startsWith("batch-build/"))).toBe(false);
    }
  });

  test("a refused branch whose name looks like a path is looked up as that one name", async () => {
    const gh = new FakeGitHub();
    await mainTakes0007(gh);
    const headRef = "x/%2e%2e/%2e%2e/user";
    addsMigration0007(gh, 2, "b", { headRef });
    gh.updateRefusal = "refused";
    await run(gh, options());
    expect(gh.headLookups).toEqual([headRef]);
    expect(gh.pulls.get(2)!.labels).not.toContain(QUEUE_LABEL);
    expect(gh.comments[0]!.body).toContain("GitHub refused to update its branch.");
  });

  test("an outage postpones a move, any other failure ejects that PR, and the queue goes on", async () => {
    for (const [failure, ejected] of [
      [new GitHubError(502, "graphql", "bad gateway"), false],
      [new GitHubError(429, "graphql", "slow down"), false],
      [new GitHubError(403, "graphql", "API rate limit exceeded for installation"), false],
      [new GitHubNetworkError("graphql", new TypeError("fetch failed")), false],
      // A bug in our own code is not an outage: it would fail every pass.
      [new TypeError("Cannot read properties of null (reading 'map')"), true],
      [new GitHubError(403, "graphql", "Resource not accessible by integration"), true],
      [new Error("GraphQL: Could not resolve to a Repository"), true],
      [new Error("10000 does not fit a four-digit migration number"), true],
    ] as const) {
      const gh = new FakeGitHub();
      await mainTakes0007(gh);
      addsMigration0007(gh, 2, "b");
      gh.addPull(5);
      gh.readFailure = failure;
      await run(gh, options());
      expect(gh.branchUpdates).toEqual([]);
      expect(gh.pulls.get(2)!.labels.includes(QUEUE_LABEL)).toBe(!ejected);
      if (ejected)
        expect(gh.comments[0]!.body).toContain(`moving it failed (${failure.message.slice(0, 20)}`);
      else expect(gh.comments).toEqual([]);
      expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([5]);
    }
  });

  test("a failure after the branch update never ejects the moved PR", async () => {
    const gh = new FakeGitHub();
    await mainTakes0007(gh);
    addsMigration0007(gh, 2, "b");
    gh.commentFailure = new Error("comments are down");
    await run(gh, options());
    expect(gh.branchUpdates).toHaveLength(1);
    expect(gh.pulls.get(2)!.labels).toContain(QUEUE_LABEL);
    expect(gh.comments).toEqual([]);
  });

  test("never moves a migration on a production or release branch", async () => {
    for (const extra of [{ headRef: "production" }, { title: "Version" }]) {
      const gh = new FakeGitHub();
      await mainTakes0007(gh);
      addsMigration0007(gh, 2, "b", extra);
      await run(gh, options());
      expect(gh.branchUpdates).toEqual([]);
      expect(gh.pulls.get(2)!.labels).not.toContain(QUEUE_LABEL);
      expect(gh.comments[0]!.body).toContain("bun scripts/renumber-migration.ts 0007_b --next");
    }
  });

  test("a Git conflict parks a PR whose migration number main already uses instead of moving it", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1, { files: ["packages/db/drizzle/0007_a.sql"], labels: [] });
    const landed = gh.store([gh.pulls.get(1)!.head], [await gh.mainSha()], "Change 1 (#1)");
    gh.refs.set("main", landed);
    gh.pulls.get(1)!.merged = landed;
    gh.addPull(2, { files: ["packages/db/drizzle/0007_b.sql"], mergeable: "CONFLICTING" });
    gh.regenerateWith = (input) => ({
      conclusion: "success",
      result: {
        version: 1,
        ...input,
        outcome: "conflict",
        conflicted: ["packages/db/src/schema.ts"],
      },
    });

    await run(gh, options());
    await run(gh, options());
    expect(gh.branchUpdates).toEqual([]);
    expect(gh.pulls.get(2)!.labels).toContain(QUEUE_LABEL);
    expect(gh.comments).toHaveLength(1);
    expect(gh.comments[0]!.body).toContain("it conflicts with main in `packages/db/src/schema.ts`");
    expect(gh.dispatches).toHaveLength(1);
  });

  test("stops when a landed tree differs from the tested tree", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    await run(gh, options());
    gh.finishCi(gh.batch().sha, "success");
    gh.landedExtra = ["unexpected"];
    await expect(run(gh, options())).rejects.toBeInstanceOf(LandingMismatch);
  });

  test("a member's new head with the tested tree keeps its batch and lands that head", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    gh.addPull(2);
    await run(gh, options());
    const built = gh.batch();

    // Main merged into #2 again: a new head, the same content.
    const old = gh.pulls.get(2)!.head;
    const fresh = hash("head:2 with main merged again");
    gh.sameContent.set(fresh, old);
    gh.pulls.get(2)!.head = fresh;
    await run(gh, options());
    expect(gh.batch().sha).toBe(built.sha);
    expect([...gh.refs.keys()].some((name) => name.startsWith("batch-build/"))).toBe(false);

    gh.finishCi(built.sha, "success");
    await run(gh, options());
    expect(gh.pulls.get(1)!.merged).toBeDefined();
    expect(gh.pulls.get(2)!.merged).toBeDefined();
    expect(gh.commits.get(await gh.mainSha())!.tree).toBe(built.manifest.members[1]!.tree);
  });

  test("the first member's new head is checked at its own place in the batch", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    gh.addPull(2);
    await run(gh, options());
    const built = gh.batch();

    const fresh = hash("head:1 rebased");
    gh.sameContent.set(fresh, gh.pulls.get(1)!.head);
    gh.pulls.get(1)!.head = fresh;
    await run(gh, options());
    expect(gh.batch().sha).toBe(built.sha);

    gh.finishCi(built.sha, "success");
    await run(gh, options());
    expect(gh.pulls.get(1)!.merged).toBeDefined();
    expect(gh.pulls.get(2)!.merged).toBeDefined();
    expect(gh.commits.get(await gh.mainSha())!.tree).toBe(built.manifest.members[1]!.tree);
  });

  test("a new head that now conflicts is parked out of its batch, never landed", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    gh.addPull(2);
    await run(gh, options());
    const built = gh.batch();

    const fresh = hash("head:2 conflicting");
    gh.sameContent.set(fresh, gh.pulls.get(2)!.head);
    gh.pulls.get(2)!.head = fresh;
    gh.pulls.get(2)!.mergeable = "CONFLICTING";
    gh.finishCi(built.sha, "success");
    await run(gh, options());
    expect(gh.pulls.get(2)!.merged).toBeUndefined();
    expect(gh.pulls.get(2)!.labels).toContain(QUEUE_LABEL);
    expect(gh.pulls.get(2)!.labels).not.toContain(IN_BATCH_LABEL);
    expect(gh.comments.map((c) => c.number)).toEqual([2]);
    expect(gh.comments[0]!.body).toContain(
      "took this PR out of the running batch because it conflicts with main",
    );
    expect(gh.comments[0]!.body).not.toContain("merge-batcher:conflict");
    expect(gh.pulls.get(1)!.merged).toBeUndefined();
    expect(gh.refs.get(built.name)).toBeUndefined();
    // The rest is rebuilt without it.
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([1]);
    expect(gh.dispatches).toEqual([]);

    // Out of the batch, the same head is checked again: its conflict may be
    // only in generated files, which the batcher regenerates.
    await run(gh, options());
    expect(gh.dispatches.map((d) => [d.pull, d.head])).toEqual([[2, fresh]]);
    expect(gh.comments).toHaveLength(1);
  });

  test("a Version PR's new head restarts its batch", async () => {
    const gh = new FakeGitHub();
    gh.addPull(5, { title: "Version" });
    await run(gh, options());
    const built = gh.batch();

    const fresh = hash("version regenerated");
    gh.sameContent.set(fresh, gh.pulls.get(5)!.head);
    gh.pulls.get(5)!.head = fresh;
    await run(gh, options());
    const rebuilt = gh.batch();
    expect(rebuilt.manifest.id).not.toBe(built.manifest.id);
    expect(rebuilt.manifest.members[0]).toMatchObject({ number: 5, head: fresh });
  });

  test("a member's new head with other content restarts its batch", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    gh.addPull(2);
    await run(gh, options());
    const built = gh.batch();

    const fresh = hash("head:1 with a fix");
    gh.pulls.get(1)!.head = fresh;
    await run(gh, options());
    const rebuilt = gh.batch();
    expect(rebuilt.manifest.id).not.toBe(built.manifest.id);
    expect(rebuilt.manifest.members.map((m) => [m.number, m.head])).toEqual([
      [1, fresh],
      [2, gh.pulls.get(2)!.head],
    ]);
    expect([...gh.refs.keys()].some((name) => name.startsWith("batch-build/"))).toBe(false);
  });

  test("dry run only plans", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    const actions = await run(gh, { ...options(), dryRun: true });
    expect(actions.map((a) => a.kind)).toEqual(["build"]);
    expect(gh.log).toEqual([]);
    expect(gh.marked()).toEqual([]);
  });
});

describe("regenerating generated files a PR conflicts with main in", () => {
  const GENERATED = "packages/sdk/src/site-browser-runtime.gen.ts";
  const COMMAND = "bun scripts/generate-site-browser-runtime.ts";
  const base64 = (text: string) => Buffer.from(text).toString("base64");

  /** The tree the fake's merge of main gives once the PR takes main's version of these files. */
  function mergedTree(gh: FakeGitHub, number: number, conflicted: string[]) {
    const head = gh.pulls.get(number)!.head;
    const entries = conflicted.map((path) => {
      const text = gh.texts.get(path);
      return text === undefined
        ? { path, mode: "100644", sha: null }
        : { path, mode: "100644", sha: hash(`blob:${text}`) };
    });
    const taken = hash(`tree:${hash(`tree:${head}`)}:${JSON.stringify(entries)}`);
    const main = gh.commits.get(gh.refs.get("main")!)!;
    return hash(`tree:${[...new Set([head, `tree:${taken}`, ...main.applied])].sort().join(",")}`);
  }

  function conflicting(gh: FakeGitHub, number: number, extra: Partial<FakePull> = {}) {
    gh.addPull(number, { conflicting: true, ...extra });
    gh.headCommit(number);
    gh.texts.set(GENERATED, "main's runtime");
  }

  const regenerated = (gh: FakeGitHub, number: number, tree?: string) => {
    gh.regenerateWith = (input) => ({
      conclusion: "success",
      result: {
        version: 1,
        ...input,
        outcome: "regenerated",
        conflicted: [GENERATED],
        mergedTree: tree ?? mergedTree(gh, number, [GENERATED]),
        commands: [COMMAND],
        files: [{ path: GENERATED, mode: "100644", content: base64("regenerated runtime") }],
      },
    });
  };

  test("merges main, takes main's version and writes the regenerated file; the PR stays queued", async () => {
    const gh = new FakeGitHub();
    conflicting(gh, 1);
    gh.addPull(2);
    regenerated(gh, 1);
    const head = gh.pulls.get(1)!.head;
    const expectedTree = mergedTree(gh, 1, [GENERATED]);

    await run(gh, options());
    expect(gh.dispatches).toEqual([{ pull: 1, head, main: gh.root }]);
    // Never tested while it conflicts; the rest of the queue goes on.
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([2]);
    expect(gh.branchUpdates).toEqual([]);

    await run(gh, options());
    const [update] = gh.branchUpdates;
    expect(update?.name).toBe("branch-1");
    const tip = gh.commits.get(update!.sha)!;
    const merge = gh.commits.get(tip.parents[0]!)!;
    const taken = gh.commits.get(merge.parents[0]!)!;
    expect(merge.parents[1]).toBe(gh.root);
    expect(merge.tree).toBe(expectedTree);
    expect(taken.parents).toEqual([head]);
    expect(
      gh.trees.get(taken.applied.find((a) => a.startsWith("tree:"))!.slice(5))!.entries,
    ).toEqual([{ path: GENERATED, mode: "100644", sha: hash("blob:main's runtime") }]);
    const written = [...gh.trees.values()].find((tree) => tree.base === merge.tree);
    expect(written).toEqual({
      base: merge.tree,
      entries: [{ path: GENERATED, mode: "100644", sha: hash("blob:regenerated runtime") }],
    });
    expect(gh.blobs.get(hash("blob:regenerated runtime"))).toBe(base64("regenerated runtime"));
    expect(gh.pulls.get(1)!.labels).toContain(QUEUE_LABEL);
    expect(gh.comments).toEqual([
      { number: 1, body: expect.stringContaining(`regenerated them with \`${COMMAND}\``) },
    ]);
    expect([...gh.refs.keys()].some((name) => name.startsWith("batch-build/"))).toBe(false);
  });

  test("a conflict in a file that is not generated parks the PR, naming every conflicting file, once per head", async () => {
    const gh = new FakeGitHub();
    conflicting(gh, 1);
    gh.addPull(2);
    gh.regenerateWith = (input) => ({
      conclusion: "success",
      result: {
        version: 1,
        ...input,
        outcome: "conflict",
        conflicted: ["apps/api/src/app.ts", GENERATED],
      },
    });
    await run(gh, options());
    expect(gh.pulls.get(1)!.labels).toContain(QUEUE_LABEL);
    await run(gh, options());
    expect(gh.pulls.get(1)!.labels).toContain(QUEUE_LABEL);
    const head = gh.pulls.get(1)!.head;
    expect(gh.comments).toEqual([
      {
        number: 1,
        body: expect.stringContaining(
          `<!-- merge-batcher:conflict ${head} -->\nThe merge queue is skipping this PR for now because it conflicts with main in \`apps/api/src/app.ts\`, \`${GENERATED}\`. It keeps its \`${QUEUE_LABEL}\` label`,
        ),
      },
    ]);
    expect(gh.branchUpdates).toEqual([]);
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([2]);

    // Later passes neither regenerate it again nor say it again.
    await run(gh, options());
    expect(gh.dispatches).toHaveLength(1);
    expect(gh.comments).toHaveLength(1);

    // A new head that still conflicts is regenerated and told about again.
    gh.pulls.get(1)!.head = hash("head:1 still conflicting");
    gh.headCommit(1);
    await run(gh, options());
    await run(gh, options());
    expect(gh.dispatches).toHaveLength(2);
    expect(gh.comments).toHaveLength(2);
    expect(gh.comments[1]!.body).toContain(
      `<!-- merge-batcher:conflict ${hash("head:1 still conflicting")} -->`,
    );

    // Once its branch merges main cleanly and PR CI passes, it is batched
    // without being queued again.
    gh.finishCi(gh.batch().sha, "success");
    await run(gh, options());
    gh.pulls.get(1)!.head = hash("head:1 merged main");
    gh.pulls.get(1)!.conflicting = false;
    await run(gh, options());
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([1]);
    expect(gh.comments).toHaveLength(2);
  });

  test("waits while the run is going, and parks the PR when it fails or leaves no valid result", async () => {
    for (const ending of ["failure", "invalid", "missing"] as const) {
      const gh = new FakeGitHub();
      conflicting(gh, 1);
      await run(gh, options());
      await run(gh, options());
      expect(gh.dispatches).toHaveLength(1);
      expect(gh.pulls.get(1)!.labels).toContain(QUEUE_LABEL);
      const [running] = gh.regenerationRuns.get(gh.pulls.get(1)!.head)!;
      running!.status = "completed";
      running!.conclusion = ending === "failure" ? "failure" : "success";
      // A result may only write generated files.
      if (ending === "invalid")
        running!.result = JSON.stringify({
          version: 1,
          pull: 1,
          head: gh.pulls.get(1)!.head,
          main: gh.root,
          outcome: "regenerated",
          conflicted: [GENERATED],
          mergedTree: mergedTree(gh, 1, [GENERATED]),
          commands: [COMMAND],
          files: [{ path: ".github/workflows/ci.yml", mode: "100644", content: base64("x") }],
        });
      await run(gh, options());
      expect(gh.pulls.get(1)!.labels).toContain(QUEUE_LABEL);
      expect(gh.comments[0]!.body).toContain(
        ending === "failure"
          ? `could not regenerate its generated files: ${running!.url} did not succeed`
          : `could not regenerate its generated files: ${running!.url} left no valid result`,
      );
      expect(gh.branchUpdates).toEqual([]);
    }
  });

  test("never writes a result whose merge of main differs from GitHub's", async () => {
    const gh = new FakeGitHub();
    conflicting(gh, 1);
    regenerated(gh, 1, hash("another tree"));
    await run(gh, options());
    await run(gh, options());
    expect(gh.branchUpdates).toEqual([]);
    expect(gh.pulls.get(1)!.labels).toContain(QUEUE_LABEL);
    expect(gh.comments[0]!.body).toContain("GitHub's merge of main differs from the one");
  });

  test("never merges a commit that is not on main, whatever the result says", async () => {
    const gh = new FakeGitHub();
    conflicting(gh, 1);
    const side = gh.store(["side"], [gh.root], "Not on main");
    regenerated(gh, 1);
    const honest = gh.regenerateWith!;
    gh.regenerateWith = (input) => {
      const ended = honest(input);
      return { ...ended, result: { ...ended.result!, main: side } };
    };
    await run(gh, options());
    await run(gh, options());
    expect(gh.branchUpdates).toEqual([]);
    expect(gh.pulls.get(1)!.labels).toContain(QUEUE_LABEL);
    expect(gh.comments[0]!.body).toContain(`merged ${side.slice(0, 10)}, which is not on main`);
  });

  test("a clean merge on an older main asks again on the current one; on the same main it parks", async () => {
    const gh = new FakeGitHub();
    conflicting(gh, 1);
    gh.regenerateWith = (input) => ({
      conclusion: "success",
      result: { version: 1, ...input, outcome: "clean" },
    });
    await run(gh, options());
    const moved = gh.store(["elsewhere"], [gh.root], "Another change");
    gh.refs.set("main", moved);
    await run(gh, options());
    expect(gh.dispatches.map((d) => d.main)).toEqual([gh.root, moved]);
    expect(gh.pulls.get(1)!.labels).toContain(QUEUE_LABEL);
    await run(gh, options());
    expect(gh.pulls.get(1)!.labels).toContain(QUEUE_LABEL);
    expect(gh.comments[0]!.body).toContain(
      "skipping this PR for now because it conflicts with main.",
    );
  });

  test("GitHub failing postpones it; a production branch is parked without regenerating", async () => {
    const gh = new FakeGitHub();
    conflicting(gh, 1);
    conflicting(gh, 2, { headRef: "production" });
    const regenerations = gh.regenerations.bind(gh);
    gh.regenerations = async () => {
      throw new GitHubError(502, "actions/workflows", "bad gateway");
    };
    await run(gh, options());
    expect(gh.pulls.get(1)!.labels).toContain(QUEUE_LABEL);
    expect(gh.pulls.get(2)!.labels).toContain(QUEUE_LABEL);
    expect(gh.comments).toEqual([
      { number: 2, body: expect.stringContaining("because it conflicts with main.") },
    ]);
    gh.regenerations = regenerations;
    await run(gh, options());
    expect(gh.dispatches.map((d) => d.pull)).toEqual([1]);
  });
});

describe("the in-batch label", () => {
  test("names exactly the running batch's members, from build to landing", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    gh.addPull(2);
    gh.addPull(3, { files: [".github/workflows/ci.yml"] });
    await run(gh, options());
    expect(gh.createdLabels).toEqual([IN_BATCH_LABEL]);
    expect(gh.marked()).toEqual([1, 2]);

    gh.finishCi(gh.batch().sha, "success");
    await run(gh, options());
    // The landed PRs lose it; the CI change now running alone gets it.
    expect(gh.pulls.get(1)!.merged).toBeDefined();
    expect(gh.marked()).toEqual([3]);

    gh.finishCi(gh.batch().sha, "success");
    await run(gh, options());
    expect(gh.marked()).toEqual([]);
  });

  test("a pushed member restarts the batch without it, says so on the PR, and moves the label", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    gh.addPull(2);
    gh.addPull(3);
    await run(gh, options());
    const first = gh.batch();
    gh.runsBySha.set(first.sha, [
      {
        id: 7,
        workflow: CI_WORKFLOW,
        status: "in_progress",
        conclusion: null,
        attempt: 1,
        url: "u",
      },
    ]);

    // A new head is not green yet, so the batch is rebuilt from the other two.
    Object.assign(gh.pulls.get(2)!, { head: hash("head:2b"), green: false });
    await run(gh, options());
    expect(gh.log).toContain("cancel 7");
    const second = gh.batch();
    expect(second.manifest.members.map((m) => m.number)).toEqual([1, 3]);
    expect(gh.marked()).toEqual([1, 3]);
    expect(gh.comments).toEqual([
      {
        number: 2,
        body: expect.stringContaining(
          `Merge batch \`${first.manifest.id}\` was cancelled because #2 has a new head while CI was testing it. It restarted CI for #1, #3, which are tested again without this PR.`,
        ),
      },
    ]);
  });

  test("a member leaving the queue keeps the bisection that was in progress", async () => {
    const gh = new FakeGitHub();
    for (const n of [1, 2, 3, 4]) gh.addPull(n);
    await run(gh, options());
    gh.finishCi(gh.batch().sha, "failure", 2);
    await run(gh, options());
    expect(gh.batch().manifest).toMatchObject({ pending: [[3, 4]] });
    expect(gh.marked()).toEqual([1, 2]);

    const pull = gh.pulls.get(2)!;
    pull.labels = pull.labels.filter((l) => l !== QUEUE_LABEL);
    await run(gh, options());
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([1]);
    expect(gh.batch().manifest.pending).toEqual([[3, 4]]);
    expect(gh.marked()).toEqual([1]);
    expect(gh.comments.at(-1)!.body).toContain("because #2 left the queue");
  });

  test("an ejected culprit loses the label", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    await run(gh, options());
    expect(gh.marked()).toEqual([1]);
    gh.finishCi(gh.batch().sha, "failure", 2);
    await run(gh, options());
    expect(gh.pulls.get(1)!.labels).not.toContain(QUEUE_LABEL);
    expect(gh.marked()).toEqual([]);
  });

  test("a member the batcher parks itself gets no comment blaming it", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    gh.addPull(2);
    await run(gh, options());
    gh.pulls.get(2)!.conflicting = true;
    await run(gh, options());
    expect(gh.comments.map((c) => c.number)).toEqual([2]);
    expect(gh.comments[0]!.body).toContain("took this PR out of the running batch");
    expect(gh.pulls.get(2)!.labels).toContain(QUEUE_LABEL);
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([1]);
    expect(gh.marked()).toEqual([1]);
  });

  test("label failures never stop batching", async () => {
    const gh = new FakeGitHub();
    gh.labelsFail = true;
    const lines: string[] = [];
    gh.addPull(1);
    await run(gh, { ...options(), log: (line) => lines.push(line) });
    expect(gh.batch().manifest.members.map((m) => m.number)).toEqual([1]);
    expect(lines.some((l) => l.startsWith("Could not mark #1"))).toBe(true);

    gh.finishCi(gh.batch().sha, "success");
    await run(gh, options());
    expect(gh.pulls.get(1)!.merged).toBeDefined();
  });
});

/**
 * GitHub's queue, with real Git doing the merges, so a stacked PR's squash and
 * its true merge differ exactly as they do on GitHub.
 */
class GitBackedGitHub extends FakeGitHub {
  constructor(readonly dir: string) {
    super();
    this.git(["init", "--quiet", "--bare"]);
    this.refs.set("main", this.write([], { shared: "one\n" }, "root"));
  }

  exec(args: string[], input = "") {
    const identity = { NAME: "Test", EMAIL: "test@example.com", DATE: "1800000000 +0000" };
    const env = Object.fromEntries(
      Object.entries(identity).flatMap(([key, value]) => [
        [`GIT_AUTHOR_${key}`, value],
        [`GIT_COMMITTER_${key}`, value],
      ]),
    );
    return spawnSync("git", args, {
      cwd: this.dir,
      input,
      encoding: "utf8",
      env: { ...process.env, ...env, GIT_DIR: this.dir },
    });
  }

  git(args: string[], input = "") {
    const result = this.exec(args, input);
    if (result.status !== 0) throw new Error(`git ${args[0]}: ${result.stderr}`);
    return result.stdout.trim();
  }

  /** A commit with exactly these files. */
  write(parents: string[], files: Record<string, string>, message: string) {
    const entries = Object.entries(files).map(
      ([path, text]) =>
        `100644 blob ${this.git(["hash-object", "-w", "--stdin"], text)}\t${path}\n`,
    );
    return this.record(this.git(["mktree"], entries.join("")), parents, message);
  }

  record(tree: string, parents: string[], message: string) {
    const sha = this.git(
      ["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent])],
      message,
    );
    // Later commits are newer: the pass tells two stacked batches apart by date.
    const date = NOW + this.commits.size;
    this.commits.set(sha, { sha, tree, message, date, applied: [], parents });
    return sha;
  }

  /** The tree of merging `head` into `base`, or null when they conflict. */
  merged(base: string, head: string) {
    const result = this.exec(["merge-tree", "--write-tree", base, head]);
    if (result.status !== 0 && result.status !== 1) throw new Error(result.stderr);
    return result.status === 0 ? result.stdout.trim() : null;
  }

  text(commit: string, path: string) {
    return this.git(["show", `${commit}:${path}`]);
  }

  override async mergeInto(branch: string, head: string, message: string): Promise<MergeResult> {
    const base = this.refs.get(branch)!;
    const tree = this.merged(base, head);
    if (tree === null) return { kind: "conflict" };
    const sha = this.record(tree, [base, head], message);
    this.refs.set(branch, sha);
    return { kind: "merged", sha, tree };
  }

  /** PRs whose commits GitHub does not list in full. */
  unlisted = new Set<number>();

  override async pullCommits(numbers: number[]) {
    this.commitLookups.push(numbers.length);
    const root = this.git(["rev-list", "--max-parents=0", this.refs.get("main")!]);
    return new Map(
      numbers.map((number) => {
        const head = this.pulls.get(number)!.head;
        const own = this.git(["rev-list", head, `^${root}`]).split("\n");
        return [number, this.unlisted.has(number) ? null : own] as const;
      }),
    );
  }

  override async createCommit(tree: string, parents: string[], message: string) {
    return this.record(tree, parents, message);
  }

  override async mergePull(
    number: number,
    input: { sha: string; method: "squash" | "merge"; title?: string; message: string },
  ) {
    const main = this.refs.get("main")!;
    const tree = this.merged(main, input.sha);
    if (tree === null)
      throw new GitHubError(405, `pulls/${number}/merge`, "Pull Request has merge conflicts");
    const parents = input.method === "merge" ? [main, input.sha] : [main];
    const sha = this.record(tree, parents, `${input.title ?? ""}\n\n${input.message}`);
    this.refs.set("main", sha);
    this.pulls.get(number)!.merged = sha;
    return sha;
  }
}

describe("a candidate has the history it lands with", () => {
  const dirs: string[] = [];
  const repository = () => {
    const dir = mkdtempSync(join(tmpdir(), "batcher-git-"));
    dirs.push(dir);
    return new GitBackedGitHub(dir);
  };
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  const logged = async (gh: GitHub) => {
    const lines: string[] = [];
    await run(gh, { ...options(), log: (line) => lines.push(line) });
    return lines.join("\n");
  };
  const batches = (gh: FakeGitHub) =>
    [...gh.refs]
      .filter(([name]) => name.startsWith("batch/"))
      .map(([name, sha]) => ({
        name,
        sha,
        manifest: parseManifest(gh.commits.get(sha)!.message)!,
      }));
  const numbers = (manifest: { members: { number: number }[] }) =>
    manifest.members.map((m) => m.number);

  /** #1 changes the shared file; #2 is branched from #1 with these files. */
  const stack = async (gh: GitBackedGitHub, upper: Record<string, string>) => {
    const lower = gh.write([await gh.mainSha()], { shared: "two\n" }, "lower");
    gh.addPull(1, { head: lower });
    return gh.write([lower], upper, "upper");
  };
  const scratches = (gh: FakeGitHub) => gh.log.filter((l) => l.startsWith("create batch-build/"));
  const deferred = "Deferring #2: it conflicts with an earlier PR";

  test("a stacked PR that conflicts once the lower one is squashed waits, and the rest land", async () => {
    const gh = repository();
    const base = await gh.mainSha();
    gh.addPull(2, { head: await stack(gh, { shared: "three\n" }) });
    gh.addPull(3, { head: gh.write([base], { shared: "one\n", other: "x\n" }, "other") });

    const log = await logged(gh);
    expect(log).toContain(deferred);
    expect(log).toContain("keeps its label and place");
    const built = gh.batch();
    expect(numbers(built.manifest)).toEqual([1, 3]);
    // One more scratch branch, for #1's squash, and none left behind.
    expect(scratches(gh)).toHaveLength(2);
    expect([...gh.refs.keys()].filter((name) => name.startsWith("batch-build/"))).toEqual([]);
    expect(gh.pulls.get(2)!.labels).toEqual([QUEUE_LABEL]);
    expect(gh.comments).toEqual([]);

    gh.finishCi(built.sha, "success");
    await run(gh, options());
    expect(gh.pulls.get(1)!.merged).toBeDefined();
    expect(gh.pulls.get(3)!.merged).toBeDefined();
    expect((await gh.commit(await gh.mainSha())).tree).toBe(built.manifest.members[1]!.tree);
    expect(gh.pulls.get(2)!.labels).toContain(QUEUE_LABEL);
  });

  test("a stacked PR waits too when the lower one is in the batch below", async () => {
    const gh = repository();
    const base = await gh.mainSha();
    const upper = await stack(gh, { shared: "three\n" });
    await run(gh, options());
    const front = gh.batch();
    gh.addPull(2, { head: upper });
    gh.addPull(3, { head: gh.write([base], { shared: "one\n", other: "x\n" }, "other") });

    expect(await logged(gh)).toContain(deferred);
    const stacked = batches(gh).find((b) => b.name !== front.name)!;
    expect(numbers(stacked.manifest)).toEqual([1, 3]);
    expect(stacked.manifest.stackedOn).toEqual({ id: front.manifest.id, count: 1 });

    gh.finishCi(front.sha, "success");
    gh.finishCi(stacked.sha, "success");
    await run(gh, options());
    expect(gh.pulls.get(1)!.merged).toBeDefined();
    expect(gh.pulls.get(3)!.merged).toBeDefined();
    expect(gh.pulls.get(2)!.labels).toContain(QUEUE_LABEL);
  });

  test("CI tests the tree that lands when a stacked PR undoes part of the lower one", async () => {
    const gh = repository();
    // A true merge keeps the undo; on top of #1's squash, #2 no longer changes that file.
    gh.addPull(2, { head: await stack(gh, { shared: "one\n", extra: "x\n" }) });
    await run(gh, options());
    const built = gh.batch();
    expect(numbers(built.manifest)).toEqual([1, 2]);
    gh.finishCi(built.sha, "success");
    await run(gh, options());
    const main = await gh.mainSha();
    expect((await gh.commit(main)).tree).toBe(built.manifest.members[1]!.tree);
    expect(gh.text(main, "shared")).toBe("two");
    expect(gh.text(main, "extra")).toBe("x");
  });

  test("a stacked pair that merges cleanly as squashes shares a batch, across batches too", async () => {
    for (const together of [true, false]) {
      const gh = repository();
      const upper = await stack(gh, { shared: "two\n", extra: "x\n" });
      if (!together) await run(gh, options());
      gh.addPull(2, { head: upper });
      await run(gh, options());
      const built = batches(gh);
      expect(built.map((b) => numbers(b.manifest))).toEqual(together ? [[1, 2]] : [[1], [1, 2]]);
      for (const batch of built) gh.finishCi(batch.sha, "success");
      await run(gh, options());
      expect(gh.pulls.get(2)!.merged).toBeDefined();
      expect((await gh.commit(await gh.mainSha())).tree).toBe(
        built.at(-1)!.manifest.members[1]!.tree,
      );
    }
  });

  test("the lower PR queued behind the one stacked on it does not stop the pass", async () => {
    const gh = repository();
    const upper = await stack(gh, { shared: "two\n", extra: "x\n" });
    gh.pulls.get(1)!.labels = [];
    gh.addPull(2, { head: upper });
    gh.addPull(4, { head: gh.pulls.get(1)!.head });
    gh.pulls.delete(1);
    await run(gh, options());
    const built = gh.batch();
    expect(numbers(built.manifest)).toEqual([2, 4]);
    gh.finishCi(built.sha, "success");
    await run(gh, options());
    expect(gh.pulls.get(4)!.merged).toBeDefined();
  });

  test("unrelated PRs share a batch with no extra writes, and a Version PR stays a true merge", async () => {
    const gh = repository();
    const base = await gh.mainSha();
    for (const number of [1, 2, 3]) {
      const files = { shared: "one\n", [`p${number}`]: "x\n" };
      gh.addPull(number, { head: gh.write([base], files, `${number}`) });
    }
    await run(gh, options());
    const built = gh.batch();
    expect(numbers(built.manifest)).toEqual([1, 2, 3]);
    expect(gh.commitLookups).toEqual([3]);
    expect(scratches(gh)).toHaveLength(1);
    gh.finishCi(built.sha, "success");
    await run(gh, options());
    expect((await gh.commit(await gh.mainSha())).tree).toBe(built.manifest.members[2]!.tree);

    const release = repository();
    const main = await release.mainSha();
    const head = release.write([main], { shared: "one\n", version: "2\n" }, "version");
    release.addPull(5, { title: "Version", head });
    await run(release, options());
    const version = release.batch();
    const merge = await release.commit((await release.commit(version.sha)).parents[0]!);
    expect(merge.parents).toEqual([main, head]);
    expect(scratches(release)).toHaveLength(1);
    release.finishCi(version.sha, "success");
    await run(release, options());
    expect((await release.commit(await release.mainSha())).parents).toEqual([main, head]);
  });

  test("a member's new head is rechecked on the squashed candidate", async () => {
    const gh = repository();
    const base = await gh.mainSha();
    const files = { shared: "two\n", extra: "x\n" };
    gh.addPull(2, { head: await stack(gh, files) });
    await run(gh, options());
    const built = gh.batch();
    // Rebased onto main without #1's commits: a different history, the same result.
    const rebased = gh.write([base], { shared: "one\n", extra: "x\n" }, "rebased");
    gh.pulls.get(2)!.head = rebased;
    expect(await logged(gh)).toContain(`#2 has a new head with the tree`);
    expect(gh.batch().sha).toBe(built.sha);
    // One that now conflicts with #1's squash is not kept.
    gh.pulls.get(2)!.head = gh.write([base], { shared: "four\n", extra: "x\n" }, "changed");
    await run(gh, options());
    expect(batches(gh).some((b) => b.sha === built.sha)).toBe(false);
  });

  test("a new head stacked on an earlier member is rechecked as it would land", async () => {
    const gh = repository();
    const base = await gh.mainSha();
    const upper = await stack(gh, { shared: "one\n", extra: "x\n" });
    gh.addPull(2, { head: gh.write([base], { shared: "one\n", extra: "x\n" }, "alone") });
    await run(gh, options());
    const built = gh.batch();
    // Its true merge would undo #1; on #1's squash it gives the tested tree.
    gh.pulls.get(2)!.head = upper;
    expect(await logged(gh)).toContain("#2 has a new head with the tree");
    gh.finishCi(built.sha, "success");
    await run(gh, options());
    expect(gh.pulls.get(2)!.merged).toBeDefined();
    expect((await gh.commit(await gh.mainSha())).tree).toBe(built.manifest.members[1]!.tree);
  });

  // #1 lands while the batch built on it, #3, still tests; then #2 merges the
  // main that has #1's squash, so only main's real commits give its tree.
  for (const stacked of [true, false])
    for (const shared of ["one\n", "three\n"])
      test(`a ${stacked ? "once stacked" : "separate"} PR that merged main after the lower batch landed and ${shared === "one\n" ? "undoes" : "changes"} its line lands as tested`, async () => {
        const gh = repository();
        const base = await gh.mainSha();
        const upper = await stack(gh, { shared: "two\n", extra: "x\n" });
        await run(gh, options());
        const first = gh.batch();
        gh.addPull(3, { head: gh.write([base], { shared: "one\n", other: "x\n" }, "other") });
        await run(gh, options());
        const second = batches(gh).find((b) => b.name !== first.name)!;
        gh.finishCi(first.sha, "success");
        await run(gh, options());
        expect(gh.pulls.get(1)!.merged).toBeDefined();

        const own = stacked ? upper : gh.write([base], { shared: "one\n", extra: "x\n" }, "own");
        const files = { shared, extra: "x\n" };
        gh.addPull(2, { head: gh.write([own, await gh.mainSha()], files, "merge main") });
        await run(gh, options());
        const third = batches(gh).find((b) => b.name !== second.name)!;
        expect(numbers(third.manifest)).toEqual([3, 2]);
        expect(third.manifest.stackedOn).toEqual({ id: second.manifest.id, count: 1 });

        gh.finishCi(second.sha, "success");
        gh.finishCi(third.sha, "success");
        await run(gh, options());
        const main = await gh.mainSha();
        expect(gh.pulls.get(2)!.merged).toBeDefined();
        expect((await gh.commit(main)).tree).toBe(third.manifest.members[1]!.tree);
        expect(gh.text(main, "shared")).toBe(shared.trim());
      });

  test("a new head in a batch built on a squashed start is rechecked there", async () => {
    const gh = repository();
    const base = await gh.mainSha();
    const upper = await stack(gh, { shared: "two\n", extra: "x\n" });
    await run(gh, options());
    const front = gh.batch();
    gh.addPull(2, { head: upper });
    await run(gh, options());
    const above = batches(gh).find((b) => b.name !== front.name)!;
    gh.pulls.get(2)!.head = gh.write([base], { shared: "one\n", extra: "x\n" }, "rebased");
    expect(await logged(gh)).toContain("#2 has a new head with the tree");
    expect(batches(gh).map((b) => b.sha)).toContain(above.sha);
  });

  test("a failed lookup of commits during a recheck rebuilds the batch, not fails the pass", async () => {
    const gh = repository();
    const base = await gh.mainSha();
    gh.addPull(1, { head: gh.write([base], { shared: "two\n" }, "one") });
    gh.addPull(2, { head: gh.write([base], { shared: "one\n", extra: "x\n" }, "two") });
    await run(gh, options());
    const built = gh.batch();
    gh.pulls.get(2)!.head = gh.write([base], { shared: "one\n", extra: "x\n" }, "again");
    const lookup = gh.pullCommits.bind(gh);
    let failures = 0;
    gh.pullCommits = async (list) => {
      if (failures++ === 0) throw new Error("no answer");
      return lookup(list);
    };
    expect(await logged(gh)).toContain("Could not recheck the new heads");
    expect(batches(gh).some((b) => b.sha === built.sha)).toBe(false);
  });

  test("a replaced scratch branch that cannot be deleted does not stop the build", async () => {
    const gh = repository();
    gh.addPull(2, { head: await stack(gh, { shared: "two\n", extra: "x\n" }) });
    const remove = gh.deleteBranch.bind(gh);
    let failures = 0;
    gh.deleteBranch = async (branch) => {
      if (branch.startsWith("batch-build/") && failures++ === 0) throw new Error("no answer");
      return remove(branch);
    };
    expect(await logged(gh)).toContain("Could not delete batch-build/");
    expect(numbers(gh.batch().manifest)).toEqual([1, 2]);
    await run(gh, options());
    expect([...gh.refs.keys()].filter((name) => name.startsWith("batch-build/"))).toEqual([]);
  });

  test("a PR whose commits GitHub does not list in full counts as stacked", async () => {
    const gh = repository();
    gh.addPull(2, { head: await stack(gh, { shared: "three\n" }) });
    gh.unlisted.add(2);
    expect(await logged(gh)).toContain(deferred);
    expect(numbers(gh.batch().manifest)).toEqual([1]);
  });
});

describe("a batch built on the running batch", () => {
  const batches = (gh: FakeGitHub) =>
    [...gh.refs]
      .filter(([name]) => name.startsWith("batch/"))
      .map(([name, sha]) => ({
        name,
        sha,
        manifest: parseManifest(gh.commits.get(sha)!.message)!,
      }));

  test("tests on the running batch's candidate and lands right after it, as main CI attests", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    gh.addPull(2);
    const base = await gh.mainSha();
    await run(gh, options());
    const front = gh.batch();

    gh.addPull(3);
    await run(gh, options());
    const stacked = batches(gh).find((b) => b.name !== front.name)!;
    expect(stacked.manifest).toMatchObject({
      base,
      stackedOn: { id: front.manifest.id, count: 2 },
    });
    expect(stacked.manifest.members.map((m) => m.number)).toEqual([1, 2, 3]);
    expect(stacked.manifest.members.slice(0, 2)).toEqual(front.manifest.members);
    expect(gh.pulls.get(3)!.labels).toContain(IN_BATCH_LABEL);

    // Its result waits for the batch below it.
    gh.finishCi(stacked.sha, "success");
    await run(gh, options());
    expect(gh.log.filter((l) => l.startsWith("merge"))).toEqual([]);

    gh.finishCi(front.sha, "success");
    await run(gh, options());
    expect(gh.log.filter((l) => l.startsWith("merge"))).toEqual([
      "merge #1 squash Change 1 (#1)",
      "merge #2 squash Change 2 (#2)",
      // In the same pass, now that main is the batch below it landed as tested.
      "merge #3 squash Change 3 (#3)",
    ]);

    // Main is what the receipt checks: each member one first-parent step
    // above the last, from the stacked batch's base, with the tested trees.
    const chain: { tree: string; message: string }[] = [];
    let sha = await gh.mainSha();
    while (sha !== base) {
      const commit = gh.commits.get(sha)!;
      chain.unshift(commit);
      sha = commit.parents[0]!;
    }
    expect(chain.map((c) => c.tree)).toEqual(stacked.manifest.members.map((m) => m.tree));
    expect(chain.map((c) => c.message.split("\n").at(-1))).toEqual([
      `Batch: ${front.manifest.id}`,
      `Batch: ${front.manifest.id}`,
      `Batch: ${stacked.manifest.id}`,
    ]);
    expect(batches(gh)).toEqual([]);
  });

  test("is rebuilt on main when the batch below it fails", async () => {
    const gh = new FakeGitHub();
    gh.addPull(1);
    await run(gh, options());
    const front = gh.batch();
    gh.addPull(2);
    await run(gh, options());
    const stacked = batches(gh).find((b) => b.name !== front.name)!;

    gh.finishCi(front.sha, "failure", 2, ["Lint"]);
    await run(gh, options());
    expect(gh.pulls.get(1)!.labels).not.toContain(QUEUE_LABEL);
    expect(gh.refs.get(stacked.name)).toBeUndefined();
    const rebuilt = gh.batch();
    expect(rebuilt.manifest.stackedOn).toBeUndefined();
    expect(rebuilt.manifest.base).toBe(await gh.mainSha());
    expect(rebuilt.manifest.members.map((m) => m.number)).toEqual([2]);
  });
});
