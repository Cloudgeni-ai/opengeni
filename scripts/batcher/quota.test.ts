import { describe, expect, test } from "bun:test";
import { GitHubRateLimitError, RestGitHub } from "./github";
import { CI_WORKFLOW, DEFAULT_SETTINGS, renderManifest, QUEUE_LABEL, type Manifest } from "./model";
import { PR_CHECK, PR_WORKFLOW, run } from "./pass";

const NOW = Date.parse("2026-12-24T09:00:00Z");
const at = (ms: number) => new Date(ms).toISOString();
const sha = (n: number) => n.toString(16).padStart(40, "0");
const MAIN = sha(1);
const TREE = sha(2);
const TIP = sha(3);
const headOf = (number: number) => sha(100_000 + number);
const numberOf = (head: string) => Number.parseInt(head, 16) - 100_000;

interface Check {
  id: number;
  status?: string;
  conclusion?: string | null;
  workflow?: string;
  /** The run its details link names, if not its own. */
  linkedRun?: number;
}
interface Pull {
  checks: Check[];
  files: { path: string; changeType: string; previous?: string }[];
  comments: { body: string; updatedAt: number }[];
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
}

/**
 * GitHub's HTTP API over a queue of PRs, with a batch running, answering REST
 * and GraphQL from the same data and counting requests.
 */
class Api {
  pulls = new Map<number, Pull>();
  requests: { quota: "rest" | "graphql"; method: string; url: string; query: string }[] = [];
  /** Answers instead of GitHub when it returns something. */
  intercept: (request: Api["requests"][number]) => Response | undefined = () => undefined;
  /** Changes a GraphQL answer before it is sent. */
  amend: (answer: { data: any; errors?: unknown[] }, query: string) => void = () => {};
  time = NOW;
  slept: number[] = [];
  lines: string[] = [];

  constructor(count: number, pull: Partial<Pull> = {}) {
    for (let number = 1; number <= count; number++)
      this.pulls.set(number, {
        checks: [{ id: 1_000 + number }],
        files: [{ path: `packages/p${number}/index.ts`, changeType: "MODIFIED" }],
        comments: [],
        mergeable: "MERGEABLE",
        ...pull,
      });
  }

  get options() {
    return {
      log: (line: string) => void this.lines.push(line),
      now: () => this.time,
      sleep: async (ms: number) => {
        this.slept.push(ms);
        this.time += ms;
      },
    };
  }

  get gh() {
    return new RestGitHub("o/r", "token", this.fetch, this.options);
  }

  count(quota: "rest" | "graphql") {
    return this.requests.filter((r) => r.quota === quota).length;
  }

  fetch = (async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const graphql = url.endsWith("/graphql");
    const request = {
      quota: graphql ? ("graphql" as const) : ("rest" as const),
      method: String(init.method),
      url: url.replace("https://api.github.com/repos/o/r/", ""),
      query: String(body.query ?? ""),
    };
    this.requests.push(request);
    const answer = this.intercept(request);
    if (answer) return answer;
    if (!graphql) return Response.json(this.rest(request.url));
    const result = { data: { repository: this.graphql(body.query, body.variables) } };
    this.amend(result, body.query);
    return Response.json(result);
  }) as unknown as typeof fetch;

  private run(check: Check) {
    return `https://github.com/o/r/actions/runs/${check.linkedRun ?? check.id}/job/1`;
  }

  private commit(head: string) {
    const manifest: Manifest = {
      schemaVersion: 2,
      id: "0123456789ab",
      base: MAIN,
      members: [{ number: 1, title: "Change 1", head: headOf(1), tree: TREE }],
      pending: [],
    };
    return {
      sha: head,
      tree: { sha: TREE },
      message: head === TIP ? renderManifest(manifest) : "x",
      committer: { date: at(NOW - 600_000) },
      parents: [{ sha: MAIN }],
    };
  }

  private rest(url: string): unknown {
    const [path] = url.split("?") as [string];
    const pull = (number: string | undefined) => this.pulls.get(Number(number))!;
    let match: RegExpExecArray | null;
    if (path === "git/ref/heads/main") return { object: { sha: MAIN } };
    if (path === "git/matching-refs/heads/batch/")
      return [{ ref: "refs/heads/batch/0123456789ab", object: { sha: TIP } }];
    if (path.startsWith("git/matching-refs/")) return [];
    if ((match = /^git\/commits\/(\w+)$/.exec(path))) return this.commit(match[1]!);
    if ((match = /^commits\/(\w+)\/check-runs$/.exec(path)))
      return {
        check_runs: this.pulls
          .get(numberOf(match[1]!))!
          .checks.slice()
          .sort((a, b) => b.id - a.id)
          .map((check) => ({
            status: check.status ?? "completed",
            conclusion: check.conclusion === undefined ? "success" : check.conclusion,
            completed_at: at(NOW - 300_000),
            details_url: this.run(check),
            app: { slug: "github-actions" },
          })),
      };
    if ((match = /^actions\/runs\/(\d+)$/.exec(path)))
      for (const [number, { checks }] of this.pulls)
        for (const check of checks)
          if (check.id === Number(match[1]))
            return { path: check.workflow ?? PR_WORKFLOW, head_sha: headOf(number) };
    if (path === "actions/runs")
      return {
        workflow_runs: [
          {
            id: 7,
            path: CI_WORKFLOW,
            event: "push",
            head_branch: "batch/0123456789ab",
            head_sha: TIP,
            status: "in_progress",
            conclusion: null,
            run_attempt: 1,
            html_url: "https://github.com/o/r/actions/runs/7",
            updated_at: at(NOW),
          },
        ],
      };
    const status: Record<string, string> = { ADDED: "added", DELETED: "removed" };
    if ((match = /^pulls\/(\d+)\/files$/.exec(path))) {
      const page = Number(new URLSearchParams(url.split("?")[1]).get("page"));
      return pull(match[1])
        .files.slice((page - 1) * 100, page * 100)
        .map((file) => ({
          filename: file.path,
          status: status[file.changeType] ?? file.changeType.toLowerCase(),
          ...(file.previous ? { previous_filename: file.previous } : {}),
        }));
    }
    if ((match = /^issues\/(\d+)\/comments$/.exec(path))) {
      const since = Date.parse(new URLSearchParams(url.split("?")[1]).get("since")!);
      return pull(match[1])
        .comments.filter((comment) => comment.updatedAt >= since)
        .map(({ body }) => ({ body }));
    }
    if (path === "issues") return [{ number: 1 }];
    throw new Error(`The fake does not answer ${url}`);
  }

  private graphql(query: string, variables: Record<string, any>) {
    const page = <T>(all: T[], size: number) => ({
      pageInfo: { hasNextPage: all.length > size, endCursor: String(size) },
      nodes: all.slice(0, size),
    });
    if (query.includes("pullRequests(")) {
      const from = Number(variables.cursor ?? 0);
      const open = [...this.pulls].map(([number, pull]) => ({
        id: `node${number}`,
        number,
        title: `Change ${number}`,
        headRefOid: headOf(number),
        headRefName: `branch-${number}`,
        isCrossRepository: false,
        isDraft: false,
        mergeable: pull.mergeable,
        autoMergeRequest: null,
        labels: { nodes: [{ name: QUEUE_LABEL }] },
        timelineItems: {
          nodes: [{ createdAt: at(NOW - 3_600_000 + number), label: { name: QUEUE_LABEL } }],
        },
      }));
      return {
        pullRequests: {
          pageInfo: { hasNextPage: open.length > from + 50, endCursor: String(from + 50) },
          nodes: open.slice(from, from + 50),
        },
      };
    }
    const nodes: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(variables)) {
      const index = key.replace(/^\D+/, "");
      if (/^head\d+$/.test(key))
        nodes[`c${index}`] = {
          oid: value,
          committedDate: at(NOW - 600_000),
          checkSuites: page(
            this.pulls.get(numberOf(value))!.checks.map((check) => ({
              app: { slug: "github-actions" },
              workflowRun: { databaseId: check.id, file: { path: check.workflow ?? PR_WORKFLOW } },
              checkRuns: page(
                [
                  {
                    databaseId: check.id,
                    status: (check.status ?? "completed").toUpperCase(),
                    conclusion:
                      check.conclusion === undefined
                        ? "SUCCESS"
                        : (check.conclusion?.toUpperCase() ?? null),
                    completedAt: at(NOW - 300_000),
                    detailsUrl: this.run(check),
                  },
                ],
                5,
              ),
            })),
            20,
          ),
        };
      if (/^number\d+$/.test(key)) {
        const pull = this.pulls.get(value)!;
        nodes[`p${index}`] = {
          files: page(pull.files, 100),
          comments: page(
            pull.comments
              .slice()
              .sort((a, b) => b.updatedAt - a.updatedAt)
              .map(({ body, updatedAt }) => ({ body, updatedAt: at(updatedAt) })),
            20,
          ),
        };
      }
    }
    return nodes;
  }
}

/** One pass that has nothing to do, as while a batch is being tested. */
async function idlePass(api: Api) {
  await run(api.gh, {
    ...api.options,
    settings: { ...DEFAULT_SETTINGS, concurrentBatches: 1 },
    deadline: NOW,
  });
  expect(api.lines).toContain("Nothing to do");
  return { rest: api.count("rest"), graphql: api.count("graphql") };
}

describe("a pass's requests", () => {
  for (const mergeable of ["MERGEABLE", "UNKNOWN"] as const)
    test(`do not grow by one or more for each queued PR (${mergeable})`, async () => {
      const few = await idlePass(new Api(10, { mergeable }));
      const queued = await idlePass(new Api(82, { mergeable }));
      const many = await idlePass(new Api(200, { mergeable }));
      // Whatever the queue's length: main, the batch, its run and its label.
      expect(queued.rest).toBe(few.rest);
      expect(many.rest).toBe(few.rest);
      expect(many.rest).toBeLessThanOrEqual(12);
      // 200 PRs: 4 pages, 20 queries for checks, 8 for files and 8 for comments.
      expect(many.graphql).toBeLessThanOrEqual(40);
    });
});

describe("RestGitHub.checks", () => {
  const read = async (api: Api) => (await api.gh.checks([headOf(1)], PR_CHECK)).get(headOf(1));
  const passed = {
    status: "completed",
    conclusion: "success",
    completedAt: NOW - 300_000,
    workflow: PR_WORKFLOW,
    runHeadSha: headOf(1),
  };

  test("reads each head's check, its workflow and its head together", async () => {
    const api = new Api(23);
    api.pulls.get(2)!.checks = [];
    api.pulls.get(3)!.checks = [{ id: 5, status: "in_progress", conclusion: null }];
    api.pulls.get(4)!.checks = [{ id: 6, workflow: ".github/workflows/other.yml" }];
    const checks = await api.gh.checks(
      [...api.pulls.keys()].map((number) => headOf(number)),
      PR_CHECK,
    );
    expect(checks.size).toBe(23);
    expect(checks.get(headOf(1))).toEqual(passed);
    expect(checks.get(headOf(2))).toBeNull();
    expect(checks.get(headOf(3))).toMatchObject({ status: "in_progress", conclusion: null });
    expect(checks.get(headOf(4))).toMatchObject({ workflow: ".github/workflows/other.yml" });
    expect(checks.get(headOf(23))).toMatchObject({ runHeadSha: headOf(23) });
    expect([api.count("rest"), api.count("graphql")]).toEqual([0, 3]);
  });

  test("the newest of several checks on one head counts, whatever its result", async () => {
    const api = new Api(1);
    api.pulls.get(1)!.checks = [
      { id: 10 },
      { id: 12, status: "queued", conclusion: null },
      { id: 11, conclusion: "failure" },
    ];
    expect(await read(api)).toMatchObject({ status: "queued", conclusion: null });
    api.pulls.get(1)!.checks = [{ id: 10 }, { id: 11, conclusion: "failure" }];
    expect(await read(api)).toMatchObject({ conclusion: "failure" });
  });

  const oneByOne = (api: Api) =>
    expect(api.requests.map((r) => r.quota)).toEqual(["graphql", "rest", "rest"]);

  test("a head GraphQL answers with an error is read over REST, the others are kept", async () => {
    const api = new Api(2);
    api.pulls.get(1)!.checks = [{ id: 10, conclusion: "failure" }];
    api.amend = (answer) => {
      // Partial data next to an error would read as "no check".
      answer.data.repository.c0.checkSuites.nodes = [];
      answer.errors = [
        { message: "Resource limits exceeded", path: ["repository", "c0", "checkSuites"] },
      ];
    };
    const checks = await api.gh.checks([headOf(1), headOf(2)], PR_CHECK);
    expect(checks.get(headOf(1))).toMatchObject({ conclusion: "failure" });
    expect(checks.get(headOf(2))).toMatchObject({ conclusion: "success" });
    oneByOne(api);
  });

  test("an error that names no head, or no answer at all, is read over REST", async () => {
    for (const amend of [
      (answer: { data: any; errors?: unknown[] }) => {
        answer.errors = [{ message: "Something went wrong" }];
      },
      (answer: { data: any }) => {
        answer.data = null;
      },
      (answer: { data: any }) => {
        answer.data.repository.c0 = null;
      },
    ]) {
      const api = new Api(1);
      api.amend = amend;
      expect(await read(api)).toEqual(passed);
      oneByOne(api);
    }
  });

  test("more suites than one answer holds, or a link to another run, is read over REST", async () => {
    const crowded = new Api(1);
    crowded.pulls.get(1)!.checks = Array.from({ length: 21 }, (_, i) => ({
      id: 10 + i,
      conclusion: i === 20 ? "failure" : "success",
    }));
    expect(await read(crowded)).toMatchObject({ conclusion: "failure" });
    oneByOne(crowded);

    const linked = new Api(2);
    linked.pulls.get(2)!.checks = [{ id: 50, workflow: ".github/workflows/other.yml" }];
    linked.pulls.get(1)!.checks = [{ id: 10, linkedRun: 50 }];
    expect(await read(linked)).toMatchObject({
      workflow: ".github/workflows/other.yml",
      runHeadSha: headOf(2),
    });
    oneByOne(linked);
  });

  test("a query GitHub keeps failing is retried, then read over REST", async () => {
    const api = new Api(1);
    api.intercept = ({ quota }) =>
      quota === "graphql" ? new Response("Bad gateway", { status: 502 }) : undefined;
    expect(await read(api)).toEqual(passed);
    expect([api.count("graphql"), api.count("rest")]).toEqual([3, 2]);
  });
});

describe("RestGitHub.changedFiles", () => {
  test("lists files in REST's words, and reads renames and long lists over REST", async () => {
    const api = new Api(3);
    api.pulls.get(1)!.files = [
      { path: "a", changeType: "ADDED" },
      { path: "b", changeType: "DELETED" },
      { path: "c", changeType: "MODIFIED" },
    ];
    api.pulls.get(2)!.files = [{ path: "new", changeType: "RENAMED", previous: "old" }];
    api.pulls.get(3)!.files = Array.from({ length: 101 }, (_, i) => ({
      path: `f${i}`,
      changeType: "ADDED",
    }));
    const files = await api.gh.changedFiles([1, 2, 3]);
    expect(files.get(1)).toEqual([
      { path: "a", status: "added" },
      { path: "b", status: "removed" },
      { path: "c", status: "modified" },
    ]);
    expect(files.get(2)).toEqual([{ path: "new", status: "renamed", previous: "old" }]);
    expect(files.get(3)).toHaveLength(101);
    expect(api.requests.map((r) => r.url).slice(1)).toEqual([
      "pulls/2/files?per_page=100&page=1",
      "pulls/3/files?per_page=100&page=1",
      "pulls/3/files?per_page=100&page=2",
    ]);
  });
});

describe("RestGitHub.commentsSinceHead", () => {
  test("keeps the comments since the head, and reads a busy PR over REST", async () => {
    const api = new Api(2);
    api.pulls.get(1)!.comments = [
      { body: "old", updatedAt: NOW - 700_001 },
      { body: "recent", updatedAt: NOW - 700_000 },
    ];
    api.pulls.get(2)!.comments = Array.from({ length: 21 }, (_, i) => ({
      body: `c${i}`,
      updatedAt: NOW - i,
    }));
    const bodies = await api.gh.commentsSinceHead(
      [1, 2].map((number) => ({ number, headSha: headOf(number) })),
      100_000,
    );
    expect(bodies.get(1)).toEqual(["recent"]);
    expect(bodies.get(2)).toHaveLength(21);
  });
});

test("an empty entry in a GraphQL list sends that PR to REST", async () => {
  const api = new Api(1);
  api.pulls.get(1)!.comments = [{ body: "recent", updatedAt: NOW }];
  api.amend = ({ data }) => {
    data.repository.c0?.checkSuites.nodes.push(null);
    data.repository.p0?.files.nodes.push(null);
    data.repository.p0?.comments.nodes.push(null);
  };
  const checks = await api.gh.checks([headOf(1)], "PR required");
  expect(checks.get(headOf(1))?.conclusion).toBe("success");
  const files = await api.gh.changedFiles([1]);
  expect(files.get(1)).toHaveLength(1);
  const comments = await api.gh.commentsSinceHead([{ number: 1, headSha: headOf(1) }], 0);
  expect(comments.get(1)).toEqual(["recent"]);
  expect([api.count("graphql"), api.count("rest")]).toEqual([3, 5]);
});

describe("GitHub's rate limit", () => {
  const exceeded = (resetAt: number) =>
    new Response(JSON.stringify({ message: "API rate limit exceeded for installation ID 1." }), {
      status: 403,
      headers: {
        "x-ratelimit-limit": "5000",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(resetAt / 1000),
      },
    });

  test("a used-up quota ends the pass with its reset time, and nothing more is sent", async () => {
    const api = new Api(1);
    const reset = NOW + 1_200_000;
    api.intercept = ({ quota }) => (quota === "rest" ? exceeded(reset) : undefined);
    const { gh } = api;
    const error = await gh.mainSha().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubRateLimitError);
    expect((error as GitHubRateLimitError).resetAt).toBe(reset + 1_000);
    await expect(gh.comment(1, "x")).rejects.toBeInstanceOf(GitHubRateLimitError);
    expect(api.requests).toHaveLength(1);
    expect(api.slept).toEqual([]);
    // GraphQL has a quota of its own.
    expect((await gh.queuedPulls(QUEUE_LABEL)).length).toBe(1);
    expect(gh.usage()).toBe(
      `1 REST requests (0 of 5000 left until ${at(reset)}), 1 GraphQL requests`,
    );
    // Once it has reset, requests are sent again.
    api.intercept = () => undefined;
    api.time = reset + 1_000;
    expect(await gh.mainSha()).toBe(MAIN);
  });

  test("a short wait is done in place, also for a write, which was not carried out", async () => {
    for (const status of [403, 429]) {
      const api = new Api(1);
      let refusals = 1;
      api.intercept = () =>
        refusals-- > 0
          ? new Response("You have exceeded a secondary rate limit", {
              status,
              headers: { "retry-after": "30" },
            })
          : Response.json({});
      await api.gh.comment(1, "x");
      expect(api.slept).toEqual([30_000]);
      expect(api.requests.map((r) => r.method)).toEqual(["POST", "POST"]);
    }
  });

  test("waits in place add up to two minutes at most", async () => {
    const api = new Api(1);
    api.intercept = () => new Response("You have exceeded a secondary rate limit", { status: 403 });
    await expect(api.gh.mainSha()).rejects.toBeInstanceOf(GitHubRateLimitError);
    expect(api.slept).toEqual([60_000, 60_000]);
  });

  test("GraphQL's own refusal, sent with status 200, counts too", async () => {
    const api = new Api(1);
    api.intercept = ({ quota }) =>
      quota === "graphql"
        ? new Response(
            JSON.stringify({
              errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
            }),
            {
              headers: {
                "x-ratelimit-remaining": "0",
                "x-ratelimit-reset": String((NOW + 900_000) / 1000),
              },
            },
          )
        : undefined;
    await expect(api.gh.checks([headOf(1)], PR_CHECK)).rejects.toMatchObject({
      resetAt: NOW + 901_000,
    });
    expect(api.requests).toHaveLength(1);
  });

  test("a write whose outcome is unknown is never repeated, over REST or GraphQL", async () => {
    for (const write of [
      (gh: RestGitHub) => gh.comment(1, "x"),
      (gh: RestGitHub) => gh.disableAutoMerge("node1"),
    ])
      for (const answer of [
        () => new Response("Bad gateway", { status: 502 }),
        () => {
          throw new TypeError("connection reset");
        },
      ]) {
        const api = new Api(1);
        api.intercept = answer;
        await expect(write(api.gh)).rejects.toThrow();
        expect(api.requests).toHaveLength(1);
      }
  });

  test("another refusal is not a rate limit", async () => {
    const api = new Api(1);
    api.intercept = () => new Response("Resource not accessible by integration", { status: 403 });
    const error = await api.gh.mainSha().catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(GitHubRateLimitError);
    expect(api.requests).toHaveLength(1);
  });
});
