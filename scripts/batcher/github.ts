// The few GitHub calls the batcher needs. All state lives in GitHub itself:
// queued PRs, the batch/* branch with its manifest commit, and its CI runs.

import type { RepoFile, TreeEntry } from "./renumber";
import { REGENERATE_WORKFLOW, regenerationTitle, unzipText } from "./regenerate";

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly body: string,
  ) {
    super(`GitHub ${status} for ${path}: ${body.slice(0, 300)}`);
  }
}

/**
 * GitHub refused a request because this App used up its quota, or sent too
 * much at once. The request was not carried out, whatever it was.
 */
export class GitHubRateLimitError extends GitHubError {
  constructor(
    status: number,
    path: string,
    body: string,
    /** When GitHub takes requests again (epoch ms). */
    readonly resetAt: number,
  ) {
    super(status, path, body);
  }
}

/** A request that never got an answer: the network failed or it timed out. */
export class GitHubNetworkError extends Error {
  constructor(
    readonly path: string,
    readonly failure: unknown,
  ) {
    super(`No answer from GitHub for ${path}: ${String(failure).slice(0, 300)}`);
  }
}

/**
 * GitHub refused to run a workflow run again. It answers so when asked to
 * rerun the failed jobs of a run that failed before any job started (GitHub
 * could not start the workflow), which has no failed job to rerun.
 */
export function refusesRetry(error: unknown): boolean {
  return (
    error instanceof GitHubError && error.status === 403 && /cannot be retried/i.test(error.body)
  );
}

export interface PullSummary {
  id: string;
  number: number;
  title: string;
  headSha: string;
  headRef: string;
  sameRepository: boolean;
  draft: boolean;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  labels: string[];
  /** Latest time the queue-ready label was added, if it is present. */
  labeledAt: number | null;
  /** When auto-merge was enabled, if it is. */
  autoMergeAt: number | null;
}

export interface PullFile {
  path: string;
  /** GitHub's file status: added, modified, removed, renamed, copied, changed. */
  status: string;
  /** The old path of a renamed file. */
  previous?: string;
}

export interface CheckSummary {
  conclusion: string | null;
  status: string;
  completedAt: number | null;
  workflow: string | null;
  runHeadSha: string | null;
}

export interface RunSummary {
  id: number;
  workflow: string;
  status: string;
  conclusion: string | null;
  attempt: number;
  url: string;
  /** When GitHub last changed the run (epoch ms), when known. */
  updatedAt?: number;
}

export interface CommitSummary {
  sha: string;
  tree: string;
  message: string;
  date: number;
  /** Parent commit SHAs, first parent first. */
  parents: string[];
}

export type MergeResult = { kind: "merged"; sha: string; tree: string } | { kind: "conflict" };

/** The GitHub surface the batcher uses; tests substitute an in-memory fake. */
export interface GitHub {
  mainSha(): Promise<string>;
  queuedPulls(queueLabel: string): Promise<PullSummary[]>;
  /** The newest GitHub Actions check of this name on each head, or null where there is none. */
  checks(headShas: string[], name: string): Promise<Map<string, CheckSummary | null>>;
  /** Null when the PR changes too many files to list. */
  pullFiles(number: number): Promise<PullFile[] | null>;
  /** `pullFiles` for many PRs at once. */
  changedFiles(numbers: number[]): Promise<Map<number, PullFile[] | null>>;
  /**
   * "Name <email>" of everyone with a GitHub account who wrote a commit of
   * the PR, other than whoever opened it, bots and merge commits left out.
   */
  coAuthors(number: number): Promise<string[]>;
  /** Paths of the files directly in a directory at a commit. */
  listDirectory(path: string, ref: string): Promise<string[]>;
  /** These files at a commit, keyed by path; a path that is not a file there is absent. */
  readFiles(ref: string, paths: string[]): Promise<Map<string, RepoFile>>;
  /** Files `head` changes since its merge base with `base`; null files when too many to list. */
  compareFiles(base: string, head: string): Promise<{ files: string[] | null; mergeBase: string }>;
  branches(prefix: string): Promise<{ name: string; sha: string }[]>;
  /** The head of exactly this branch, or null when it no longer exists. */
  branchHead(name: string): Promise<string | null>;
  commit(sha: string): Promise<CommitSummary>;
  runs(branch: string, sha: string): Promise<RunSummary[]>;
  /** Names of the jobs that failed or timed out in this attempt of a run. */
  failedJobs(runId: number, attempt: number): Promise<string[]>;
  /** How many jobs the latest attempt of a run has; 0 while GitHub has not started it. */
  jobCount(runId: number): Promise<number>;
  /** The status and conclusion of one attempt of a run. */
  runAttempt(
    runId: number,
    attempt: number,
  ): Promise<{ status: string; conclusion: string | null }>;
  /** Runs of the regeneration workflow for exactly this PR head, newest first. */
  regenerations(pull: number, head: string): Promise<RunSummary[]>;
  /** Start the regeneration workflow from main: merge `main` into the PR head and regenerate. */
  dispatchRegeneration(pull: number, head: string, main: string): Promise<void>;
  /** The text of one file in a run's artifact, or null when the run has no such file. */
  artifactText(runId: number, artifact: string, file: string): Promise<string | null>;
  /** Store file content given in base64; returns the blob SHA. */
  createBlob(content: string): Promise<string>;
  createBranch(name: string, sha: string): Promise<void>;
  deleteBranch(name: string): Promise<void>;
  mergeInto(branch: string, head: string, message: string): Promise<MergeResult>;
  createCommit(tree: string, parents: string[], message: string): Promise<string>;
  createTree(baseTree: string, entries: TreeEntry[]): Promise<string>;
  /** Move a branch forward to a descendant of its head; fails with 422 otherwise. */
  updateBranch(name: string, sha: string): Promise<void>;
  mergePull(
    number: number,
    input: { sha: string; method: "squash" | "merge"; title?: string; message: string },
  ): Promise<string>;
  cancelRun(id: number): Promise<void>;
  rerunFailedJobs(id: number): Promise<void>;
  /** Run every job of a finished run again, as a new attempt. */
  rerunAll(id: number): Promise<void>;
  comment(number: number, body: string): Promise<void>;
  /** The bodies of a PR's comments created or edited at or after `since` (epoch ms). */
  commentBodies(number: number, since: number): Promise<string[]>;
  /** `commentBodies` for many PRs, each since `skewMs` before its head commit's date. */
  commentsSinceHead(
    pulls: { number: number; headSha: string }[],
    skewMs: number,
  ): Promise<Map<number, string[]>>;
  removeLabel(number: number, label: string): Promise<void>;
  addLabel(number: number, label: string): Promise<void>;
  /** Creates the label unless it already exists. */
  ensureLabel(label: string, color: string, description: string): Promise<void>;
  /** Numbers of issues and PRs, open or closed, that carry the label. */
  labelled(label: string): Promise<number[]>;
  disableAutoMerge(pullId: string): Promise<void>;
}

const time = (value: unknown) => {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

/** GraphQL gives a tree entry's mode as a number, like 33188; Git writes it in octal, "100644". */
export function gitFileMode(mode: number): string {
  return mode.toString(8);
}

/**
 * A failure that says nothing about the request itself: GitHub down or
 * throttling, or no answer at all. Anything else, including a bug in our own
 * code, would fail the same way again.
 */
export function isTransientGitHubFailure(error: unknown): boolean {
  if (error instanceof GitHubRateLimitError) return true;
  if (error instanceof GitHubError)
    return (
      error.status >= 500 ||
      error.status === 429 ||
      (error.status === 403 && /rate limit/i.test(error.body))
    );
  return error instanceof GitHubNetworkError;
}

/** A branch name as URL path segments, so no part of it can change the request path. */
const branchPath = (name: string) => name.split("/").map(encodeURIComponent).join("/");

/**
 * When a PR that carries the queue label was last given it, from its newest
 * label events. If other labels (such as in-batch, added on every batch) have
 * pushed that event out of the window, it was added before the oldest event
 * read, so that time stands in: the PR stays queued instead of leaving.
 */
export function queuedTime(
  events: ({ createdAt: string; label: { name: string } } | null)[],
  queueLabel: string,
): number {
  const times = (name?: string) =>
    events
      .filter((e) => e !== null && (name === undefined || e.label?.name === name))
      .map((e) => time(e!.createdAt))
      .filter((t): t is number => t !== null);
  const queued = times(queueLabel);
  if (queued.length) return Math.max(...queued);
  const all = times();
  return all.length ? Math.min(...all) : 0;
}

const GRAPHQL = "https://api.github.com/graphql";

/** GitHub counts REST and GraphQL requests against separate quotas. */
type Quota = "REST" | "GraphQL";

/**
 * How long refused requests may wait for GitHub in place, each and in all.
 * What the pass decided on is then at most this much older; past it, the pass
 * starts over instead (see `run`).
 */
const SHORT_WAIT_MS = 60_000;
const SHORT_WAITS_MS = 120_000;

/**
 * When GitHub takes requests again after refusing one over a rate limit, or
 * null for any other answer. `everything` marks a limit on how fast requests
 * are sent, which holds for REST and GraphQL alike, unlike a used-up quota.
 */
function rateLimited(
  status: number,
  headers: Headers,
  body: string,
  now: number,
): { resetAt: number; everything: boolean } | null {
  const retryAfter = Number(headers.get("retry-after") ?? NaN);
  const refused =
    status === 429 ||
    (status === 403 && (Number.isFinite(retryAfter) || /rate limit/i.test(body))) ||
    (status === 200 && graphqlRateLimited(body));
  if (!refused) return null;
  if (Number.isFinite(retryAfter))
    return { resetAt: now + Math.max(1, retryAfter) * 1000, everything: true };
  const reset = Number(headers.get("x-ratelimit-reset") ?? NaN);
  if (headers.get("x-ratelimit-remaining") === "0" && Number.isFinite(reset))
    // A second late, so clocks that differ slightly do not cost another refusal.
    return { resetAt: Math.max(now, reset * 1000) + 1_000, everything: false };
  // GitHub asks for at least a minute when it does not say how long.
  return { resetAt: now + 60_000, everything: true };
}

/** GraphQL reports a used-up quota as an error in an answer with status 200. */
function graphqlRateLimited(body: string): boolean {
  if (!/rate.?limit/i.test(body)) return false;
  try {
    const { errors } = JSON.parse(body) as { errors?: { type?: string; message?: string }[] };
    return (
      Array.isArray(errors) &&
      errors.some((e) => e.type === "RATE_LIMITED" || /\brate limit\b/i.test(e.message ?? ""))
    );
  } catch {
    return false;
  }
}

/**
 * How many PRs one GraphQL query reads. GitHub also limits the work a single
 * query may cause: 50 heads with their checks exceeded that, 25 did not.
 */
const CHECKS_PER_QUERY = 10;
const PULLS_PER_QUERY = 25;

/** GitHub's own App, which runs Actions; its ID is the same everywhere. */
const ACTIONS_APP_ID = 15368;

/** GraphQL's file changes in REST's words. A rename or copy is read over REST, which has its old path. */
const FILE_STATUS: Record<string, string> = {
  ADDED: "added",
  DELETED: "removed",
  MODIFIED: "modified",
  CHANGED: "changed",
};

export interface RestGitHubOptions {
  log?: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class RestGitHub implements GitHub {
  private readonly api: string;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly quotas: Record<
    Quota,
    { requests: number; limitedUntil: number; headers: Headers | null }
  > = {
    REST: { requests: 0, limitedUntil: 0, headers: null },
    GraphQL: { requests: 0, limitedUntil: 0, headers: null },
  };

  constructor(
    private readonly repository: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    options: RestGitHubOptions = {},
  ) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error("Invalid repository");
    this.api = `https://api.github.com/repos/${repository}`;
    this.log = options.log ?? ((line) => console.log(line));
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => Bun.sleep(ms));
  }

  /** How long refused requests have waited in place so far. */
  private waitedMs = 0;

  /** The requests sent so far and what GitHub last said is left of each quota. */
  usage(): string {
    return (["REST", "GraphQL"] as const)
      .map((name) => {
        const { requests, headers } = this.quotas[name];
        const [remaining, limit, reset] = ["remaining", "limit", "reset"].map((key) =>
          headers?.get(`x-ratelimit-${key}`),
        );
        const left =
          remaining && limit && Number(reset)
            ? ` (${remaining} of ${limit} left until ${new Date(Number(reset) * 1000).toISOString()})`
            : "";
        return `${requests} ${name} requests${left}`;
      })
      .join(", ");
  }

  /**
   * Send one request. Only a `read` is repeated after a server error; a write
   * whose outcome is unknown is re-observed next pass. A request refused over
   * a rate limit was not carried out, so either kind waits, when that is short.
   */
  private async request(
    method: string,
    path: string,
    body?: unknown,
    okStatuses: number[] = [],
    read = method === "GET",
  ) {
    const url = path.startsWith("https://") ? path : `${this.api}/${path}`;
    const quota = this.quotas[url === GRAPHQL ? "GraphQL" : "REST"];
    let failures = 0;
    for (;;) {
      // GitHub may block an App that keeps asking while it is limited.
      if (quota.limitedUntil > this.now())
        throw new GitHubRateLimitError(
          429,
          path,
          "not sent: GitHub's rate limit has not reset yet",
          quota.limitedUntil,
        );
      let response: Response;
      quota.requests++;
      try {
        response = await this.fetchImpl(url, {
          method,
          headers: {
            authorization: `Bearer ${this.token}`,
            accept: "application/vnd.github+json",
            "x-github-api-version": "2022-11-28",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(60_000),
        });
      } catch (error) {
        // fetch rejects only when no response arrived (network failure or the
        // signal's timeout); a write's outcome is then unknown and re-observed.
        throw new GitHubNetworkError(path, error);
      }
      if (response.headers.has("x-ratelimit-limit")) quota.headers = response.headers;
      const text = await response.text();
      const limited = rateLimited(response.status, response.headers, text, this.now());
      if (limited) {
        const wait = limited.resetAt - this.now();
        if (wait <= SHORT_WAIT_MS && this.waitedMs + wait <= SHORT_WAITS_MS) {
          this.waitedMs += wait;
          this.log(
            `GitHub's rate limit refused ${path}; trying again in ${Math.ceil(wait / 1000)} s`,
          );
          await this.sleep(wait);
          continue;
        }
        for (const each of limited.everything ? Object.values(this.quotas) : [quota])
          each.limitedUntil = limited.resetAt;
        throw new GitHubRateLimitError(response.status, path, text, limited.resetAt);
      }
      if (response.ok || okStatuses.includes(response.status))
        return { status: response.status, data: text ? (JSON.parse(text) as unknown) : null };
      if (read && ++failures < 3 && response.status >= 500) {
        await this.sleep(2_000 * failures);
        continue;
      }
      throw new GitHubError(response.status, path, text);
    }
  }

  private async get<T>(path: string): Promise<T> {
    return (await this.request("GET", path)).data as T;
  }

  private async graphql<T>(
    query: string,
    variables: Record<string, unknown>,
    kind: "read" | "write" = "read",
  ): Promise<T> {
    const { data } = await this.request("POST", GRAPHQL, { query, variables }, [], kind === "read");
    const result = data as { data?: T; errors?: { message: string }[] };
    if (result.errors?.length || !result.data)
      throw new Error(`GraphQL: ${result.errors?.map((e) => e.message).join("; ") ?? "no data"}`);
    return result.data;
  }

  /**
   * Read the same thing about many PRs, several per GraphQL query: a request
   * or more for each uses up the quota as the queue grows. `field(i)` asks for
   * PR `i` of a query, with aliases and variables that end in `i`, and `parse`
   * reads the answer by alias. What GraphQL does not answer in full (`parse`
   * returns undefined) is read by `single` instead, never guessed.
   */
  private async readMany<Item, Result>(
    items: Item[],
    query: {
      what: string;
      perQuery: number;
      types: Record<string, string>;
      field: (index: number) => string;
      variables: (item: Item) => Record<string, unknown>;
      parse: (node: <T>(alias: string) => T | null, item: Item) => Result | undefined;
      single: (item: Item) => Promise<Result>;
    },
  ): Promise<Map<Item, Result>> {
    const [owner, name] = this.repository.split("/");
    const results = new Map<Item, Result>();
    const left: Item[] = [];
    for (let start = 0; start < items.length; start += query.perQuery) {
      const chunk = items.slice(start, start + query.perQuery);
      const variables: Record<string, unknown> = { owner, name };
      const types = ["$owner: String!", "$name: String!"];
      chunk.forEach((item, index) => {
        for (const [key, value] of Object.entries(query.variables(item))) {
          variables[`${key}${index}`] = value;
          types.push(`$${key}${index}: ${query.types[key]}`);
        }
      });
      const nodes = await this.answered(
        `query(${types.join(", ")}) {
          repository(owner: $owner, name: $name) { ${chunk.map((_, i) => query.field(i)).join("\n")} }
        }`,
        variables,
      );
      chunk.forEach((item, index) => {
        const node = <T>(alias: string) => (nodes[`${alias}${index}`] ?? null) as T | null;
        const result = query.parse(node, item);
        if (result === undefined) left.push(item);
        else results.set(item, result);
      });
    }
    if (left.length) this.log(`Reading the ${query.what} of ${left.length} PRs one at a time`);
    for (const item of left) results.set(item, await query.single(item));
    return results;
  }

  /** The repository fields a query answered in full; one with any error in it is left out. */
  private async answered(
    query: string,
    variables: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    let result: {
      data?: { repository?: Record<string, unknown> | null } | null;
      errors?: { message: string; path?: (string | number)[] }[];
    };
    try {
      const { data } = await this.request("POST", GRAPHQL, { query, variables }, [], true);
      result = data as typeof result;
    } catch (error) {
      // GitHub gives up on a query it finds too slow with a 5xx.
      if (!(error instanceof GitHubError) || error.status < 500) throw error;
      this.log(`GraphQL answered ${error.status}`);
      return {};
    }
    const nodes = { ...result.data?.repository };
    for (const { message, path } of result.errors ?? []) {
      this.log(`GraphQL: ${message} (${path?.join(".") ?? "no path"})`);
      if (path?.[1] === undefined) return {};
      delete nodes[path[1]];
    }
    return nodes;
  }

  async mainSha() {
    return (await this.get<{ object: { sha: string } }>("git/ref/heads/main")).object.sha;
  }

  async queuedPulls(queueLabel: string) {
    const [owner, name] = this.repository.split("/");
    const pulls: PullSummary[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      type Page = {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: {
              id: string;
              number: number;
              title: string;
              headRefOid: string;
              headRefName: string;
              isCrossRepository: boolean;
              isDraft: boolean;
              mergeable: PullSummary["mergeable"];
              autoMergeRequest: { enabledAt: string } | null;
              labels: { nodes: { name: string }[] };
              timelineItems: { nodes: ({ createdAt: string; label: { name: string } } | null)[] };
            }[];
          };
        };
      };
      const data: Page = await this.graphql<Page>(
        `query($owner: String!, $name: String!, $cursor: String) {
          repository(owner: $owner, name: $name) {
            pullRequests(states: OPEN, baseRefName: "main", first: 50, after: $cursor) {
              pageInfo { hasNextPage endCursor }
              nodes {
                id number title headRefOid headRefName isCrossRepository isDraft mergeable
                autoMergeRequest { enabledAt }
                labels(first: 30) { nodes { name } }
                timelineItems(itemTypes: [LABELED_EVENT], last: 100) {
                  nodes { ... on LabeledEvent { createdAt label { name } } }
                }
              }
            }
          }
        }`,
        { owner, name, cursor },
      );
      const { nodes, pageInfo } = data.repository.pullRequests;
      for (const node of nodes) {
        const labels = node.labels.nodes.map((l) => l.name);
        const autoMergeAt = node.autoMergeRequest ? time(node.autoMergeRequest.enabledAt) : null;
        const labeledAt = labels.includes(queueLabel)
          ? queuedTime(node.timelineItems.nodes, queueLabel)
          : null;
        if (labeledAt === null && autoMergeAt === null) continue;
        pulls.push({
          id: node.id,
          number: node.number,
          title: node.title,
          headSha: node.headRefOid,
          headRef: node.headRefName,
          sameRepository: !node.isCrossRepository,
          draft: node.isDraft,
          mergeable: node.mergeable,
          labels,
          labeledAt,
          autoMergeAt,
        });
      }
      if (!pageInfo.hasNextPage) break;
      cursor = pageInfo.endCursor;
    }
    return pulls;
  }

  async checks(headShas: string[], name: string) {
    type Run = {
      databaseId: number;
      status: string;
      conclusion: string | null;
      completedAt: string | null;
      detailsUrl: string | null;
    };
    type Suite = {
      app: { slug: string } | null;
      workflowRun: { databaseId: number; file: { path: string } | null } | null;
      checkRuns: { pageInfo: { hasNextPage: boolean }; nodes: (Run | null)[] } | null;
    };
    type Head = {
      oid: string;
      checkSuites: {
        pageInfo: { hasNextPage: boolean };
        nodes: (Suite | null)[];
      } | null;
    };
    return await this.readMany<string, CheckSummary | null>([...new Set(headShas)], {
      what: "check",
      perQuery: CHECKS_PER_QUERY,
      types: { head: "GitObjectID!", check: "String!" },
      variables: (head) => ({ head, check: name }),
      field: (i) => `c${i}: object(oid: $head${i}) { ... on Commit {
        oid
        checkSuites(first: 20, filterBy: { appId: ${ACTIONS_APP_ID} }) {
          pageInfo { hasNextPage }
          nodes {
            app { slug }
            workflowRun { databaseId file { path } }
            checkRuns(first: 5, filterBy: { checkName: $check${i}, checkType: LATEST }) {
              pageInfo { hasNextPage }
              nodes { databaseId status conclusion completedAt detailsUrl }
            }
          }
        }
      } }`,
      parse: (node, head) => {
        const commit = node<Head>("c");
        const suites = commit?.checkSuites;
        if (commit?.oid !== head || !suites || suites.pageInfo.hasNextPage) return undefined;
        const found: { run: Run; from: Suite["workflowRun"] }[] = [];
        for (const suite of suites.nodes) {
          if (!suite?.checkRuns || suite.checkRuns.pageInfo.hasNextPage) return undefined;
          for (const run of suite.checkRuns.nodes) {
            if (!run) return undefined;
            if (suite.app?.slug === "github-actions") found.push({ run, from: suite.workflowRun });
          }
        }
        // Several runs on one head each leave a check; the newest counts, as in REST's list.
        const [newest] = found.sort((a, b) => b.run.databaseId - a.run.databaseId);
        if (!newest) return null;
        const { run, from } = newest;
        // The workflow behind the check, so another workflow cannot supply it.
        const runId = /\/actions\/runs\/(\d+)/.exec(run.detailsUrl ?? "")?.[1];
        if (!from?.file || runId !== String(from.databaseId)) return undefined;
        return {
          status: run.status.toLowerCase(),
          conclusion: run.conclusion?.toLowerCase() ?? null,
          completedAt: time(run.completedAt),
          workflow: from.file.path,
          runHeadSha: commit.oid,
        };
      },
      single: (head) => this.check(head, name),
    });
  }

  /** `checks` for one head over REST. */
  private async check(headSha: string, name: string): Promise<CheckSummary | null> {
    const data = await this.get<{
      check_runs: {
        status: string;
        conclusion: string | null;
        completed_at: string | null;
        details_url: string | null;
        app: { slug: string } | null;
      }[];
    }>(`commits/${headSha}/check-runs?check_name=${encodeURIComponent(name)}&filter=latest`);
    const run = data.check_runs.find((c) => c.app?.slug === "github-actions");
    if (!run) return null;
    // The workflow behind the check, so another workflow cannot supply it.
    const runId = /\/actions\/runs\/(\d+)/.exec(run.details_url ?? "")?.[1];
    let workflow: string | null = null,
      runHeadSha: string | null = null;
    if (runId) {
      const workflowRun = await this.get<{ path: string; head_sha: string }>(
        `actions/runs/${runId}`,
      );
      workflow = workflowRun.path;
      runHeadSha = workflowRun.head_sha;
    }
    return {
      status: run.status,
      conclusion: run.conclusion,
      completedAt: time(run.completed_at),
      workflow,
      runHeadSha,
    };
  }

  async changedFiles(numbers: number[]) {
    type Pull = {
      files: {
        pageInfo: { hasNextPage: boolean };
        nodes: ({ path: string; changeType: string } | null)[];
      } | null;
    };
    return await this.readMany<number, PullFile[] | null>(numbers, {
      what: "files",
      perQuery: PULLS_PER_QUERY,
      types: { number: "Int!" },
      variables: (number) => ({ number }),
      field: (i) => `p${i}: pullRequest(number: $number${i}) {
        files(first: 100) { pageInfo { hasNextPage } nodes { path changeType } }
      }`,
      parse: (node) => {
        const files = node<Pull>("p")?.files;
        if (!files || files.pageInfo.hasNextPage) return undefined;
        const listed: PullFile[] = [];
        for (const file of files.nodes) {
          const status = file && FILE_STATUS[file.changeType];
          if (!status) return undefined;
          listed.push({ path: file.path, status });
        }
        return listed;
      },
      single: (number) => this.pullFiles(number),
    });
  }

  async pullFiles(number: number) {
    const files: PullFile[] = [];
    for (let page = 1; page <= 30; page++) {
      const batch = await this.get<
        { filename: string; status: string; previous_filename?: string }[]
      >(`pulls/${number}/files?per_page=100&page=${page}`);
      for (const file of batch)
        files.push({
          path: file.filename,
          status: file.status,
          ...(file.previous_filename ? { previous: file.previous_filename } : {}),
        });
      if (batch.length < 100) return files;
    }
    return null;
  }

  async coAuthors(number: number) {
    type Account = { login: string; type: string } | null;
    const opener = (await this.get<{ user: Account }>(`pulls/${number}`)).user?.login;
    const authors = new Map<string, string>();
    // GitHub lists at most 250 commits of a PR.
    for (let page = 1; page <= 3; page++) {
      const commits = await this.get<
        {
          author: Account;
          commit: { author: { name: string; email: string } | null };
          parents: unknown[];
        }[]
      >(`pulls/${number}/commits?per_page=100&page=${page}`);
      for (const { author, commit, parents } of commits) {
        if (!commit.author || author?.type !== "User" || author.login === opener) continue;
        if (parents.length > 1 || authors.has(author.login)) continue;
        // Never let a name or address add a line of its own to the message.
        const clean = (text: string) => text.replace(/[<>\s]+/g, " ").trim();
        authors.set(author.login, `${clean(commit.author.name)} <${clean(commit.author.email)}>`);
      }
      if (commits.length < 100) break;
    }
    return [...authors.values()];
  }

  async listDirectory(path: string, ref: string) {
    // The contents API lists up to 1,000 entries, far more than the numbered
    // directories hold.
    const entries = await this.get<{ path: string; type: string }[]>(`contents/${path}?ref=${ref}`);
    return entries.filter((entry) => entry.type === "file").map((entry) => entry.path);
  }

  async compareFiles(base: string, head: string) {
    const data = await this.get<{
      merge_base_commit: { sha: string };
      files?: { filename: string; previous_filename?: string }[];
    }>(`compare/${base}...${head}?per_page=300`);
    const files = (data.files ?? []).flatMap((f) =>
      f.previous_filename ? [f.filename, f.previous_filename] : [f.filename],
    );
    // The compare API lists at most 300 files; more is reported as unknown.
    const listed = (data.files ?? []).length < 300;
    return { files: listed ? files : null, mergeBase: data.merge_base_commit.sha };
  }

  async readFiles(ref: string, paths: string[]) {
    const files = new Map<string, RepoFile>();
    const truncated: string[] = [];
    if (!/^[0-9a-f]{40}$/.test(ref)) throw new Error(`Not a commit SHA: ${ref}`);
    const [owner, name] = this.repository.split("/");
    const directory = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
    for (let start = 0; start < paths.length; start += 40) {
      const chunk = paths.slice(start, start + 40);
      const directories = [...new Set(chunk.map(directory))];
      // Expressions travel as variables; a path never becomes query text.
      const variables: Record<string, unknown> = { owner, name };
      const fields: string[] = [];
      chunk.forEach((path, index) => {
        variables[`f${index}`] = `${ref}:${path}`;
        fields.push(
          `f${index}: object(expression: $f${index}) { ... on Blob { oid text isBinary isTruncated } }`,
        );
      });
      directories.forEach((path, index) => {
        variables[`d${index}`] = `${ref}:${path}`;
        fields.push(
          `d${index}: object(expression: $d${index}) { ... on Tree { entries { name mode type } } }`,
        );
      });
      const declared = Object.keys(variables)
        .filter((key) => key !== "owner" && key !== "name")
        .map((key) => `$${key}: String!`)
        .join(", ");
      type Blob = { oid: string; text: string | null; isBinary: boolean; isTruncated: boolean };
      type Tree = { entries: { name: string; mode: number; type: string }[] };
      const data = await this.graphql<{ repository: Record<string, Blob | Tree | null> }>(
        `query($owner: String!, $name: String!, ${declared}) {
          repository(owner: $owner, name: $name) { ${fields.join("\n")} }
        }`,
        variables,
      );
      const modes = new Map<string, string>();
      directories.forEach((path, index) => {
        const tree = data.repository[`d${index}`] as Tree | null;
        for (const entry of tree?.entries ?? [])
          if (entry.type === "blob")
            modes.set(path ? `${path}/${entry.name}` : entry.name, gitFileMode(entry.mode));
      });
      chunk.forEach((path, index) => {
        const blob = data.repository[`f${index}`] as Blob | null;
        const mode = modes.get(path);
        if (!blob?.oid || mode === undefined) return;
        files.set(path, {
          oid: blob.oid,
          mode,
          text: blob.isBinary || blob.isTruncated ? null : blob.text,
        });
        if (!blob.isBinary && blob.isTruncated) truncated.push(path);
      });
    }
    // GraphQL truncates the text of a large blob; the blob API returns it whole.
    for (const path of truncated) {
      const file = files.get(path)!;
      file.text = await this.blobText(file.oid);
    }
    return files;
  }

  /** A blob's full UTF-8 text, or null when it is not valid UTF-8. */
  private async blobText(oid: string): Promise<string | null> {
    const blob = await this.get<{ content: string; encoding: string }>(`git/blobs/${oid}`);
    if (blob.encoding !== "base64") return null;
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(blob.content, "base64"));
    } catch {
      return null;
    }
  }

  async branches(prefix: string) {
    const refs = await this.get<{ ref: string; object: { sha: string } }[]>(
      `git/matching-refs/heads/${prefix}`,
    );
    return refs.map((r) => ({ name: r.ref.slice("refs/heads/".length), sha: r.object.sha }));
  }

  async branchHead(name: string) {
    const { status, data } = await this.request(
      "GET",
      `git/ref/heads/${branchPath(name)}`,
      undefined,
      [404],
    );
    if (status === 404) return null;
    return (data as { object: { sha: string } }).object.sha;
  }

  async commit(sha: string) {
    const data = await this.get<{
      sha: string;
      tree: { sha: string };
      message: string;
      committer: { date: string };
      parents: { sha: string }[];
    }>(`git/commits/${sha}`);
    return {
      sha: data.sha,
      tree: data.tree.sha,
      message: data.message,
      date: time(data.committer.date) ?? 0,
      parents: data.parents.map((parent) => parent.sha),
    };
  }

  async runs(branch: string, sha: string) {
    const data = await this.get<{
      workflow_runs: {
        id: number;
        path: string;
        event: string;
        head_branch: string;
        head_sha: string;
        status: string;
        conclusion: string | null;
        run_attempt: number;
        html_url: string;
        updated_at: string;
      }[];
    }>(`actions/runs?branch=${encodeURIComponent(branch)}&head_sha=${sha}&event=push&per_page=100`);
    return data.workflow_runs
      .filter((r) => r.head_branch === branch && r.head_sha === sha && r.event === "push")
      .map((r) => {
        const updatedAt = time(r.updated_at);
        return {
          id: r.id,
          workflow: r.path,
          status: r.status,
          conclusion: r.conclusion,
          attempt: r.run_attempt,
          url: r.html_url,
          ...(updatedAt === null ? {} : { updatedAt }),
        };
      });
  }

  async failedJobs(runId: number, attempt: number) {
    const failed: string[] = [];
    // CI has about 65 jobs; the cap only bounds a runaway listing.
    for (let page = 1; page <= 5; page++) {
      const data = await this.get<{
        total_count: number;
        jobs: { name: string; conclusion: string | null }[];
      }>(`actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`);
      for (const job of data.jobs)
        if (job.conclusion === "failure" || job.conclusion === "timed_out") failed.push(job.name);
      if (page * 100 >= data.total_count || !data.jobs.length) return failed;
    }
    throw new Error(`Run ${runId} has more jobs than the batcher lists`);
  }

  async jobCount(runId: number) {
    const data = await this.get<{ total_count: number }>(
      `actions/runs/${runId}/jobs?filter=latest&per_page=1`,
    );
    return data.total_count;
  }

  async runAttempt(runId: number, attempt: number) {
    const data = await this.get<{ status: string; conclusion: string | null }>(
      `actions/runs/${runId}/attempts/${attempt}`,
    );
    return { status: data.status, conclusion: data.conclusion };
  }

  async regenerations(pull: number, head: string) {
    const workflow = REGENERATE_WORKFLOW.slice(REGENERATE_WORKFLOW.lastIndexOf("/") + 1);
    const data = await this.get<{
      workflow_runs: {
        id: number;
        path: string;
        event: string;
        head_branch: string;
        display_title: string;
        status: string;
        conclusion: string | null;
        run_attempt: number;
        html_url: string;
      }[];
    }>(`actions/workflows/${workflow}/runs?event=workflow_dispatch&branch=main&per_page=100`);
    const title = regenerationTitle(pull, head);
    // Only main's copy of the workflow, run for exactly this head, counts.
    return data.workflow_runs
      .filter(
        (r) =>
          r.path === REGENERATE_WORKFLOW &&
          r.event === "workflow_dispatch" &&
          r.head_branch === "main" &&
          r.display_title === title,
      )
      .sort((a, b) => b.id - a.id)
      .map((r) => ({
        id: r.id,
        workflow: r.path,
        status: r.status,
        conclusion: r.conclusion,
        attempt: r.run_attempt,
        url: r.html_url,
      }));
  }

  async dispatchRegeneration(pull: number, head: string, main: string) {
    const workflow = REGENERATE_WORKFLOW.slice(REGENERATE_WORKFLOW.lastIndexOf("/") + 1);
    await this.request("POST", `actions/workflows/${workflow}/dispatches`, {
      ref: "main",
      inputs: { pull: String(pull), head, main },
    });
  }

  async artifactText(runId: number, artifact: string, file: string) {
    const data = await this.get<{
      artifacts: { name: string; expired: boolean; archive_download_url: string }[];
    }>(`actions/runs/${runId}/artifacts?name=${encodeURIComponent(artifact)}&per_page=10`);
    const found = data.artifacts.find((a) => a.name === artifact && !a.expired);
    if (!found) return null;
    const url = found.archive_download_url;
    const fetchOnce = async (target: string, authorized: boolean) => {
      try {
        return await this.fetchImpl(target, {
          headers: authorized
            ? {
                authorization: `Bearer ${this.token}`,
                accept: "application/vnd.github+json",
                "x-github-api-version": "2022-11-28",
              }
            : {},
          redirect: "manual",
          signal: AbortSignal.timeout(60_000),
        });
      } catch (error) {
        throw new GitHubNetworkError(target, error);
      }
    };
    // GitHub answers with a redirect to short-lived storage, which takes no token.
    let response = await fetchOnce(url, true);
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location)
      response = await fetchOnce(location, false);
    if (!response.ok) throw new GitHubError(response.status, url, await response.text());
    return unzipText(new Uint8Array(await response.arrayBuffer()), file);
  }

  async createBlob(content: string) {
    const { data } = await this.request("POST", "git/blobs", { content, encoding: "base64" });
    return (data as { sha: string }).sha;
  }

  async createBranch(name: string, sha: string) {
    await this.request("POST", "git/refs", { ref: `refs/heads/${name}`, sha });
  }

  async deleteBranch(name: string) {
    // Already gone is fine: the goal is that it does not exist.
    await this.request("DELETE", `git/refs/heads/${name}`, undefined, [404, 422]);
  }

  async mergeInto(branch: string, head: string, message: string): Promise<MergeResult> {
    const result = await this.request(
      "POST",
      "merges",
      { base: branch, head, commit_message: message },
      [409],
    );
    if (result.status === 409) return { kind: "conflict" };
    const data = result.data as { sha: string; commit: { tree: { sha: string } } } | null;
    if (result.status !== 201 || !data) throw new Error(`Merging ${head} made no merge commit`);
    return { kind: "merged", sha: data.sha, tree: data.commit.tree.sha };
  }

  async createCommit(tree: string, parents: string[], message: string) {
    const { data } = await this.request("POST", "git/commits", { tree, parents, message });
    return (data as { sha: string }).sha;
  }

  async createTree(baseTree: string, entries: TreeEntry[]) {
    const { data } = await this.request("POST", "git/trees", {
      base_tree: baseTree,
      tree: entries.map((entry) => ({ ...entry, type: "blob" })),
    });
    return (data as { sha: string }).sha;
  }

  async updateBranch(name: string, sha: string) {
    await this.request("PATCH", `git/refs/heads/${branchPath(name)}`, { sha, force: false });
  }

  async mergePull(
    number: number,
    input: { sha: string; method: "squash" | "merge"; title?: string; message: string },
  ) {
    const body = {
      sha: input.sha,
      merge_method: input.method,
      ...(input.title ? { commit_title: input.title } : {}),
      commit_message: input.message,
    };
    // Right after main moves, GitHub briefly answers 405 ("Base branch was
    // modified") while it recomputes mergeability. Nothing merged, so retry.
    for (let attempt = 1; ; attempt++) {
      try {
        const { data } = await this.request("PUT", `pulls/${number}/merge`, body);
        return (data as { sha: string }).sha;
      } catch (error) {
        if (!(error instanceof GitHubError) || error.status !== 405 || attempt >= 8) throw error;
        await Bun.sleep(3_000 * attempt);
      }
    }
  }

  async cancelRun(id: number) {
    await this.request("POST", `actions/runs/${id}/cancel`, undefined, [409]);
  }

  async rerunFailedJobs(id: number) {
    await this.request("POST", `actions/runs/${id}/rerun-failed-jobs`, {});
  }

  async rerunAll(id: number) {
    await this.request("POST", `actions/runs/${id}/rerun`, {});
  }

  async comment(number: number, body: string) {
    await this.request("POST", `issues/${number}/comments`, { body });
  }

  async commentBodies(number: number, since: number) {
    const bodies: string[] = [];
    const after = encodeURIComponent(new Date(since).toISOString());
    for (let page = 1; page <= 30; page++) {
      const data = await this.get<{ body?: string | null }[]>(
        `issues/${number}/comments?since=${after}&per_page=100&page=${page}`,
      );
      bodies.push(...data.map((comment) => comment.body ?? ""));
      if (data.length < 100) break;
    }
    return bodies;
  }

  async commentsSinceHead(pulls: { number: number; headSha: string }[], skewMs: number) {
    type Head = { oid: string; committedDate: string };
    type Pull = {
      comments: {
        pageInfo: { hasNextPage: boolean };
        nodes: ({ body: string; updatedAt: string } | null)[];
      } | null;
    };
    const bodies = await this.readMany<{ number: number; headSha: string }, string[]>(pulls, {
      what: "comments",
      perQuery: PULLS_PER_QUERY,
      types: { head: "GitObjectID!", number: "Int!" },
      variables: ({ number, headSha }) => ({ head: headSha, number }),
      field: (i) => `c${i}: object(oid: $head${i}) { ... on Commit { oid committedDate } }
        p${i}: pullRequest(number: $number${i}) {
          comments(first: 20, orderBy: { field: UPDATED_AT, direction: DESC }) {
            pageInfo { hasNextPage } nodes { body updatedAt }
          }
        }`,
      parse: (node, { headSha }) => {
        const head = node<Head>("c");
        const comments = node<Pull>("p")?.comments;
        const date = time(head?.committedDate);
        if (head?.oid !== headSha || date === null || !comments) return undefined;
        const listed = comments.nodes.filter((comment) => comment !== null);
        if (listed.length < comments.nodes.length) return undefined;
        const recent = listed.filter((c) => (time(c.updatedAt) ?? 0) >= date - skewMs);
        // All 20 are recent enough, so older ones may be too.
        if (comments.pageInfo.hasNextPage && recent.length === comments.nodes.length)
          return undefined;
        return recent.map((comment) => comment.body);
      },
      single: async ({ number, headSha }) =>
        this.commentBodies(number, (await this.commit(headSha)).date - skewMs),
    });
    return new Map([...bodies].map(([{ number }, found]) => [number, found]));
  }

  async removeLabel(number: number, label: string) {
    await this.request(
      "DELETE",
      `issues/${number}/labels/${encodeURIComponent(label)}`,
      undefined,
      [404],
    );
  }

  async addLabel(number: number, label: string) {
    await this.request("POST", `issues/${number}/labels`, { labels: [label] });
  }

  async ensureLabel(label: string, color: string, description: string) {
    // 422 means it already exists.
    await this.request("POST", "labels", { name: label, color, description }, [422]);
  }

  async labelled(label: string) {
    const numbers: number[] = [];
    // The batcher clears the label as members leave, so few issues carry it.
    for (let page = 1; page <= 10; page++) {
      const batch = await this.get<{ number: number }[]>(
        `issues?labels=${encodeURIComponent(label)}&state=all&per_page=100&page=${page}`,
      );
      numbers.push(...batch.map((issue) => issue.number));
      if (batch.length < 100) break;
    }
    return numbers;
  }

  async disableAutoMerge(pullId: string) {
    await this.graphql(
      `mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }`,
      { id: pullId },
      "write",
    );
  }
}
