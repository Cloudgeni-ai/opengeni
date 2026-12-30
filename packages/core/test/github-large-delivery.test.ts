import { describe, expect, test } from "bun:test";
import {
  githubDeliveryInstallationId,
  githubDeliveryRepositoryId,
  githubOwnLogins,
  readGitHubDelivery,
} from "../src";
import { reduceGitHubPayload } from "../src/domain/event-triggers/github-large-delivery";
import { restoreGitHubWebhook } from "../src/domain/event-triggers/github-source";

// A large GitHub delivery is cut down to what Opengeni reads. The events read
// from the reduced payload have to equal those of the original, whatever the
// event and whoever sent it.

type Json = Record<string, unknown>;

const encoder = new TextEncoder();
const receivedAt = new Date("2026-12-30T08:00:00.000Z");
const FILLER = "f".repeat(1_100_000);

const headersOf = (event: string, id: string | null = "d-1") =>
  new Headers({ "x-github-event": event, ...(id ? { "x-github-delivery": id } : {}) });
const bodyOf = (payload: Json) => encoder.encode(JSON.stringify(payload));

const read = (event: string, payload: Json) =>
  readGitHubDelivery({
    headers: headersOf(event),
    body: bodyOf(payload),
    receivedAt,
    ownLogins: githubOwnLogins(["opengeni-agent"]),
  });

const user = (login: string, type = "User") => ({
  login,
  type,
  id: 1,
  avatar_url: "https://a.b/c",
});
const common = {
  installation: { id: 99, node_id: "unread" },
  repository: {
    id: 42,
    name: "api",
    full_name: "acme/api",
    private: true,
    owner: user("acme"),
    default_branch: "main",
    html_url: "https://github.com/acme/api",
    hooks_url: "https://api.github.com/repos/acme/api/hooks",
  },
  sender: user("octocat"),
  // Large, and never read.
  enterprise: { description: FILLER },
};
const pullRequest = {
  number: 7,
  title: "Add retries",
  state: "open",
  draft: false,
  merged: true,
  user: user("octocat"),
  head: { ref: "retries", sha: "abc123", repo: { description: FILLER } },
  base: { ref: "main", sha: "def", repo: { description: "unread" } },
  labels: [{ name: "backend", color: "red" }, { name: "urgent" }],
  requested_reviewers: [user("ada"), user("grace")],
  additions: 3,
  deletions: 2,
  changed_files: 1,
  html_url: "https://github.com/acme/api/pull/7",
  body: "Ünïcode 🎉 ".repeat(500),
  _links: { self: { href: "https://api.github.com/..." } },
};
const issue = {
  number: 3,
  title: "Flaky test",
  state: "open",
  user: user("octocat"),
  labels: [{ name: "bug" }],
  assignees: [user("ada")],
  pull_request: { url: "https://api.github.com/..." },
  html_url: "https://github.com/acme/api/issues/3",
  body: "It fails",
};
const comment = {
  id: 12,
  user: user("octocat"),
  author_association: "MEMBER",
  path: "src/a.ts",
  line: 4,
  html_url: "https://github.com/acme/api/issues/3#comment",
  body: `${"x".repeat(60_000)} @opengeni-agent please review`,
};
const run = {
  name: "test",
  status: "completed",
  conclusion: "failure",
  event: "push",
  head_branch: "main",
  head_sha: "abcdef123456",
  run_number: 8,
  run_attempt: 2,
  app: { slug: "actions", description: "unread" },
  pull_requests: [{ number: 7, url: "unread" }, { number: 9 }],
  html_url: "https://github.com/acme/api/runs/1",
  output: { text: FILLER },
};

const EVENTS: Array<[event: string, payload: Json]> = [
  ["pull_request", { action: "closed", pull_request: pullRequest }],
  ["pull_request", { action: "labeled", label: { name: "backend" }, pull_request: pullRequest }],
  [
    "pull_request",
    { action: "review_requested", requested_reviewer: user("ada"), pull_request: pullRequest },
  ],
  [
    "pull_request_review",
    {
      action: "submitted",
      pull_request: pullRequest,
      review: {
        id: 5,
        state: "changes_requested",
        user: user("ada"),
        html_url: "https://github.com/acme/api/pull/7#review",
        body: "Please fix",
      },
    },
  ],
  ["pull_request_review_comment", { action: "created", pull_request: pullRequest, comment }],
  ["issues", { action: "assigned", assignee: user("ada"), issue }],
  ["issue_comment", { action: "created", issue, comment }],
  [
    "push",
    {
      ref: "refs/heads/main",
      before: "000",
      after: "abc",
      created: false,
      deleted: false,
      forced: true,
      commits: Array.from({ length: 2_048 }, (_, index) => ({
        id: `${index}`.padStart(40, "a"),
        message: `Commit ${index}\n\nLonger text`,
        author: { name: "Ada", email: "unread" },
        added: ["src/a.ts"],
        modified: ["src/b.ts"],
      })),
      head_commit: { timestamp: "2026-12-30T07:59:00Z", modified: ["src/b.ts"] },
      pusher: { name: "ada" },
      compare: "https://github.com/acme/api/compare/000...abc",
    },
  ],
  ["push", { ref: "refs/tags/v1", created: true, commits: [] }],
  ["check_run", { action: "completed", check_run: run }],
  ["check_suite", { action: "completed", check_suite: run }],
  ["workflow_run", { action: "completed", workflow_run: run }],
  [
    "release",
    {
      action: "published",
      release: {
        tag_name: "v1",
        name: "One",
        draft: false,
        prerelease: true,
        html_url: "https://github.com/acme/api/releases/v1",
        body: "Notes",
      },
    },
  ],
  ["repository_dispatch", { action: "deploy", client_payload: { anything: FILLER } }],
  ["ping", { zen: "hi" }],
  // Fields missing or of another type than GitHub's.
  ["pull_request", { action: 4, pull_request: null }],
  ["issues", { action: "opened", issue: [1, "two"], repository: "none", sender: null }],
  ["push", { commits: [null, 5, "x", { message: 1 }] }],
];

describe("a large GitHub delivery cut down to what is read", () => {
  for (const [event, payload] of EVENTS) {
    test(`${event} ${String(payload.action ?? "")} reads the same as the original`, () => {
      const original: Json = { ...common, ...payload };
      const reduced = JSON.parse(
        JSON.stringify(reduceGitHubPayload(headersOf(event), original)),
      ) as Json;
      expect(read(event, reduced)).toEqual(read(event, original));
      expect(githubDeliveryInstallationId(reduced)).toBe(99);
      expect(githubDeliveryRepositoryId(reduced)).toBe(githubDeliveryRepositoryId(original));
      expect(bodyOf(reduced).byteLength).toBeLessThan(80_000);
      expect(JSON.stringify(reduced)).not.toContain("unread");
      // A replay or an older release may reduce or read it again.
      expect(reduceGitHubPayload(headersOf(event), reduced)).toEqual(reduced);
    });
  }

  test("own Apps and bots are still told apart, and a mention is still seen", () => {
    for (const [login, type] of [
      ["opengeni-agent[bot]", "Bot"],
      ["dependabot[bot]", "Bot"],
    ]) {
      const original = { ...common, sender: user(login!, type), issue, comment, action: "created" };
      const reduced = reduceGitHubPayload(headersOf("issue_comment"), original);
      expect(read("issue_comment", reduced)).toEqual(read("issue_comment", original));
    }
  });

  test("a mention at the end of the longest comment counts, a quoted one there doesn't", () => {
    const fill = "x".repeat(262_144 - 40);
    for (const [body, mentioned] of [
      [`${fill} @opengeni-agent review`, true],
      // Two units each, in case GitHub counts characters.
      [`${"🎉".repeat(65_000)} @opengeni-agent review`, true],
      [`${fill} \`@opengeni-agent review\``, false],
    ] as const) {
      const original = {
        ...common,
        action: "created",
        issue,
        comment: { ...comment, body },
      };
      const events = read("issue_comment", original);
      expect(
        read("issue_comment", reduceGitHubPayload(headersOf("issue_comment"), original)),
      ).toEqual(events);
      expect(JSON.stringify(events).includes('"mentions_app":true')).toBe(mentioned);
    }
  });

  test("a change to the installation keeps the repositories it removes", () => {
    const reduced = reduceGitHubPayload(headersOf("installation_repositories"), {
      action: "removed",
      installation: { id: 99, account: user("acme") },
      repositories_removed: [{ id: 1, full_name: "acme/one" }, null, { id: 2 }],
      repositories_added: [{ id: 3 }],
    });
    expect(reduced).toEqual({
      action: "removed",
      installation: { id: 99 },
      repositories_removed: [{ id: 1 }, null, { id: 2 }],
    });
  });

  test("a push with very long commit messages reads the same and becomes small", () => {
    const original = {
      ...common,
      ref: "refs/heads/main",
      commits: Array.from({ length: 20 }, (_, index) => ({
        id: `${index}`.padStart(40, "a"),
        message: `x${"🎉".repeat(50_000)}`,
        author: { name: "Ada" },
      })),
    };
    const reduced = reduceGitHubPayload(headersOf("push"), original) as {
      commits: Array<{ message: string }>;
    };
    expect(read("push", reduced)).toEqual(read("push", original));
    expect(bodyOf(reduced).byteLength).toBeLessThan(200_000);
    // Never cut inside a character.
    expect(reduced.commits[0]!.message).toHaveLength(4_095);
    expect(reduced.commits[0]!.message.isWellFormed()).toBe(true);
  });

  test("only a body over 1 MiB is reduced, and nothing is left of the original", () => {
    const accept = (payload: Json, id: string | null = "d-1") => {
      const restored = restoreGitHubWebhook({
        headers: headersOf("issues", id),
        body: bodyOf(payload),
        receivedAt,
      });
      if (restored.outcome !== "accepted") throw new Error(restored.reason);
      return restored.webhook;
    };
    const small = { ...common, enterprise: {}, action: "opened", issue };
    expect(accept(small).body).toEqual(bodyOf(small));

    const large = accept({ ...common, action: "opened", issue });
    expect(large.body.byteLength).toBeLessThan(5_000);
    expect(JSON.parse(new TextDecoder().decode(large.body))).toEqual(large.delivery.payload);
    expect(large.delivery.installationId).toBe(99);
    expect(large.rawBodySha256).toBeUndefined();
    // Without a delivery id it is told apart by the digest of all of it.
    const one = accept({ ...common, action: "opened", issue }, null);
    const other = accept({ ...common, action: "opened", issue, unread: 1 }, null);
    expect(one.body).toEqual(other.body);
    expect(one.rawBodySha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(one.rawBodySha256).not.toBe(other.rawBodySha256);
  });
});
