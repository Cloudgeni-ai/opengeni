import type { EventActorKind, EventTypeDescriptor } from "@opengeni/contracts";
import type { EventFieldKind } from "./event-data-shapes";
import {
  oneLine,
  parseEventTime,
  readPath,
  truncateText,
  type NormalizedEventInput,
} from "./normalize";
import { WebhookBodyError, type WebhookAdapterReading } from "./webhook-adapters";
import { verifyHexBodyHmac } from "./webhook-signatures";
import { finiteNumberOrNull, nonBlankStringOrNull, recordOrNull } from "@opengeni/contracts/values";

/**
 * GitHub App webhooks as automation events. A delivery's `X-GitHub-Event`
 * and the payload's `action` name the type (`pull_request.opened`, or `push`
 * when there is no action). The data is a compact, stable shape per event
 * family, not GitHub's payload: payloads repeat whole repository and user
 * objects, and an agent run only carries a few kilobytes of each event.
 */

/** Headers the reader uses; they are stored with the body so a delivery can be replayed. */
export const GITHUB_RETAINED_HEADERS = ["x-github-event", "x-github-delivery"] as const;

const BODY_MAX_CHARS = 1_500;
const COMMITS_MAX = 20;

type Json = Record<string, unknown>;

function bool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function login(value: unknown): string | null {
  return nonBlankStringOrNull(recordOrNull(value)?.login);
}

function logins(value: unknown): string[] {
  return Array.isArray(value) ? value.flatMap((entry) => login(entry) ?? []) : [];
}

function labelNames(value: unknown): string[] {
  return Array.isArray(value)
    ? value.flatMap((entry) => nonBlankStringOrNull(recordOrNull(entry)?.name) ?? [])
    : [];
}

function body(value: unknown): string | null {
  const found = nonBlankStringOrNull(value);
  return found === null ? null : truncateText(found, BODY_MAX_CHARS);
}

function numbers(value: unknown): number[] {
  return Array.isArray(value)
    ? value.flatMap((entry) => finiteNumberOrNull(recordOrNull(entry)?.number) ?? [])
    : [];
}

/** Drop absent fields so the data stays small and conditions see only real values. */
function compact(value: Json): Json {
  return Object.fromEntries(
    Object.entries(value).filter(
      ([, entry]) =>
        entry !== null && entry !== undefined && !(Array.isArray(entry) && !entry.length),
    ),
  );
}

function repository(payload: Json): Json | null {
  const repo = recordOrNull(payload.repository);
  if (!repo) return null;
  return compact({
    // The id lets a run attach the repository through the App allowlist.
    id: finiteNumberOrNull(repo.id),
    full_name: nonBlankStringOrNull(repo.full_name),
    name: nonBlankStringOrNull(repo.name),
    owner: login(repo.owner),
    private: bool(repo.private),
    default_branch: nonBlankStringOrNull(repo.default_branch),
    html_url: nonBlankStringOrNull(repo.html_url),
  });
}

function pullRequest(value: unknown): Json | null {
  const pr = recordOrNull(value);
  if (!pr) return null;
  return compact({
    number: finiteNumberOrNull(pr.number),
    title: nonBlankStringOrNull(pr.title),
    state: nonBlankStringOrNull(pr.state),
    draft: bool(pr.draft),
    merged: bool(pr.merged),
    user: login(pr.user),
    head: compact({
      ref: nonBlankStringOrNull(recordOrNull(pr.head)?.ref),
      sha: nonBlankStringOrNull(recordOrNull(pr.head)?.sha),
    }),
    base: compact({ ref: nonBlankStringOrNull(recordOrNull(pr.base)?.ref) }),
    labels: labelNames(pr.labels),
    requested_reviewers: logins(pr.requested_reviewers),
    additions: finiteNumberOrNull(pr.additions),
    deletions: finiteNumberOrNull(pr.deletions),
    changed_files: finiteNumberOrNull(pr.changed_files),
    html_url: nonBlankStringOrNull(pr.html_url),
    body: body(pr.body),
  });
}

function issue(value: unknown): Json | null {
  const found = recordOrNull(value);
  if (!found) return null;
  return compact({
    number: finiteNumberOrNull(found.number),
    title: nonBlankStringOrNull(found.title),
    state: nonBlankStringOrNull(found.state),
    user: login(found.user),
    labels: labelNames(found.labels),
    assignees: logins(found.assignees),
    // An issue comment's issue can be a pull request.
    pull_request: found.pull_request !== undefined && found.pull_request !== null,
    html_url: nonBlankStringOrNull(found.html_url),
    body: body(found.body),
  });
}

function comment(value: unknown): Json | null {
  const found = recordOrNull(value);
  if (!found) return null;
  return compact({
    id: finiteNumberOrNull(found.id),
    user: login(found.user),
    // OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE and so on.
    author_association: nonBlankStringOrNull(found.author_association),
    path: nonBlankStringOrNull(found.path),
    line: finiteNumberOrNull(found.line),
    html_url: nonBlankStringOrNull(found.html_url),
    body: body(found.body),
  });
}

function review(value: unknown): Json | null {
  const found = recordOrNull(value);
  if (!found) return null;
  return compact({
    id: finiteNumberOrNull(found.id),
    state: nonBlankStringOrNull(found.state)?.toLowerCase() ?? null,
    user: login(found.user),
    html_url: nonBlankStringOrNull(found.html_url),
    body: body(found.body),
  });
}

function checkRun(value: unknown): Json | null {
  const found = recordOrNull(value);
  if (!found) return null;
  return compact({
    name: nonBlankStringOrNull(found.name),
    status: nonBlankStringOrNull(found.status),
    conclusion: nonBlankStringOrNull(found.conclusion),
    head_sha: nonBlankStringOrNull(found.head_sha),
    app: nonBlankStringOrNull(recordOrNull(found.app)?.slug),
    pull_requests: numbers(found.pull_requests),
    html_url: nonBlankStringOrNull(found.html_url),
  });
}

function checkSuite(value: unknown): Json | null {
  const found = recordOrNull(value);
  if (!found) return null;
  return compact({
    status: nonBlankStringOrNull(found.status),
    conclusion: nonBlankStringOrNull(found.conclusion),
    head_branch: nonBlankStringOrNull(found.head_branch),
    head_sha: nonBlankStringOrNull(found.head_sha),
    app: nonBlankStringOrNull(recordOrNull(found.app)?.slug),
    pull_requests: numbers(found.pull_requests),
  });
}

function workflowRun(value: unknown): Json | null {
  const found = recordOrNull(value);
  if (!found) return null;
  return compact({
    name: nonBlankStringOrNull(found.name),
    status: nonBlankStringOrNull(found.status),
    conclusion: nonBlankStringOrNull(found.conclusion),
    event: nonBlankStringOrNull(found.event),
    head_branch: nonBlankStringOrNull(found.head_branch),
    head_sha: nonBlankStringOrNull(found.head_sha),
    run_number: finiteNumberOrNull(found.run_number),
    run_attempt: finiteNumberOrNull(found.run_attempt),
    pull_requests: numbers(found.pull_requests),
    html_url: nonBlankStringOrNull(found.html_url),
  });
}

function release(value: unknown): Json | null {
  const found = recordOrNull(value);
  if (!found) return null;
  return compact({
    tag_name: nonBlankStringOrNull(found.tag_name),
    name: nonBlankStringOrNull(found.name),
    draft: bool(found.draft),
    prerelease: bool(found.prerelease),
    html_url: nonBlankStringOrNull(found.html_url),
    body: body(found.body),
  });
}

function firstLine(value: unknown): string | null {
  const found = nonBlankStringOrNull(value);
  return found === null ? null : truncateText(found.split("\n")[0]!.trim(), 200);
}

function push(payload: Json): Json {
  const ref = nonBlankStringOrNull(payload.ref) ?? "";
  const commits = Array.isArray(payload.commits) ? payload.commits : [];
  return compact({
    ref,
    branch: ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null,
    tag: ref.startsWith("refs/tags/") ? ref.slice("refs/tags/".length) : null,
    before: nonBlankStringOrNull(payload.before),
    after: nonBlankStringOrNull(payload.after),
    created: bool(payload.created),
    deleted: bool(payload.deleted),
    forced: bool(payload.forced),
    commit_count: commits.length,
    commits: commits.slice(0, COMMITS_MAX).flatMap((entry) => {
      const found = recordOrNull(entry);
      return found
        ? [
            compact({
              id: nonBlankStringOrNull(found.id)?.slice(0, 12) ?? null,
              message: firstLine(found.message),
              author: nonBlankStringOrNull(recordOrNull(found.author)?.name),
            }),
          ]
        : [];
    }),
    pusher: nonBlankStringOrNull(recordOrNull(payload.pusher)?.name),
    compare: nonBlankStringOrNull(payload.compare),
  });
}

const PULL_REQUEST_VERBS: Record<string, string> = {
  opened: "opened",
  reopened: "reopened",
  edited: "edited",
  synchronize: "updated with new commits",
  ready_for_review: "ready for review",
  converted_to_draft: "turned into a draft",
  review_requested: "review requested",
  assigned: "assigned",
  labeled: "labeled",
  unlabeled: "unlabeled",
};

function verb(action: string | null, table: Record<string, string>): string {
  if (!action) return "changed";
  return table[action] ?? action.replaceAll("_", " ");
}

function reviewVerb(state: string | null): string {
  if (state === "approved") return "approved";
  if (state === "changes_requested") return "requested changes on";
  return "reviewed";
}

type Shaped = {
  subject: string | null;
  summary: string;
  url: string | null;
  data: Json;
  occurredAt?: Date | null;
};

/** The compact data, subject and one-line summary for one GitHub event. */
function shape(event: string, action: string | null, payload: Json): Shaped {
  const repo = repository(payload);
  const repoName = nonBlankStringOrNull(repo?.full_name) ?? "a repository";
  const actor = login(payload.sender);
  const base = { action, repository: repo, sender: actor };
  const ref = (number: unknown) => `${repoName}#${String(number ?? "?")}`;
  switch (event) {
    case "pull_request": {
      const pr = pullRequest(payload.pull_request);
      const merged = action === "closed" && pr?.merged === true;
      const label = nonBlankStringOrNull(recordOrNull(payload.label)?.name);
      const requested = login(payload.requested_reviewer);
      const what = merged
        ? "merged"
        : action === "closed"
          ? "closed without merging"
          : verb(action, PULL_REQUEST_VERBS);
      const detail = label ? ` (${label})` : requested ? ` from ${requested}` : "";
      return {
        subject: ref(pr?.number),
        summary: `Pull request ${what}${detail}: ${ref(pr?.number)} ${nonBlankStringOrNull(pr?.title) ?? ""}`,
        url: nonBlankStringOrNull(pr?.html_url),
        data: compact({
          ...base,
          pull_request: pr,
          label,
          requested_reviewer: requested,
        }),
      };
    }
    case "pull_request_review": {
      const pr = pullRequest(payload.pull_request);
      const found = review(payload.review);
      return {
        subject: ref(pr?.number),
        summary: `${nonBlankStringOrNull(found?.user) ?? actor ?? "Someone"} ${reviewVerb(nonBlankStringOrNull(found?.state))} ${ref(pr?.number)} ${nonBlankStringOrNull(pr?.title) ?? ""}`,
        url: nonBlankStringOrNull(found?.html_url) ?? nonBlankStringOrNull(pr?.html_url),
        data: compact({ ...base, review: found, pull_request: pr }),
      };
    }
    case "pull_request_review_comment": {
      const pr = pullRequest(payload.pull_request);
      const found = comment(payload.comment);
      return {
        subject: ref(pr?.number),
        summary: `${nonBlankStringOrNull(found?.user) ?? actor ?? "Someone"} commented on the code in ${ref(pr?.number)} ${nonBlankStringOrNull(pr?.title) ?? ""}`,
        url: nonBlankStringOrNull(found?.html_url),
        data: compact({ ...base, comment: found, pull_request: pr }),
      };
    }
    case "issues": {
      const found = issue(payload.issue);
      const label = nonBlankStringOrNull(recordOrNull(payload.label)?.name);
      const assignee = login(payload.assignee);
      const detail = label ? ` (${label})` : assignee ? ` to ${assignee}` : "";
      return {
        subject: ref(found?.number),
        summary: `Issue ${verb(action, {})}${detail}: ${ref(found?.number)} ${nonBlankStringOrNull(found?.title) ?? ""}`,
        url: nonBlankStringOrNull(found?.html_url),
        data: compact({ ...base, issue: found, label, assignee }),
      };
    }
    case "issue_comment": {
      const found = issue(payload.issue);
      const reply = comment(payload.comment);
      const kind = found?.pull_request === true ? "pull request" : "issue";
      return {
        subject: ref(found?.number),
        summary: `${nonBlankStringOrNull(reply?.user) ?? actor ?? "Someone"} commented on ${kind} ${ref(found?.number)} ${nonBlankStringOrNull(found?.title) ?? ""}`,
        url: nonBlankStringOrNull(reply?.html_url) ?? nonBlankStringOrNull(found?.html_url),
        data: compact({ ...base, comment: reply, issue: found }),
      };
    }
    case "push": {
      const pushed = push(payload);
      const where =
        nonBlankStringOrNull(pushed.branch) ??
        nonBlankStringOrNull(pushed.tag) ??
        nonBlankStringOrNull(pushed.ref) ??
        "a ref";
      const count = finiteNumberOrNull(pushed.commit_count) ?? 0;
      const what =
        pushed.deleted === true
          ? `${where} was deleted`
          : pushed.created === true && count === 0
            ? `${where} was created`
            : `${count} commit${count === 1 ? "" : "s"} pushed to ${where}${pushed.forced === true ? " (force push)" : ""}`;
      const head = recordOrNull(payload.head_commit);
      return {
        subject: `${repoName}@${where}`,
        summary: `${what} in ${repoName}`,
        url: nonBlankStringOrNull(pushed.compare) ?? nonBlankStringOrNull(repo?.html_url),
        data: compact({ ...base, ...pushed }),
        occurredAt: parseEventTime(head?.timestamp),
      };
    }
    case "check_run": {
      const run = checkRun(payload.check_run);
      const outcome =
        nonBlankStringOrNull(run?.conclusion) ??
        nonBlankStringOrNull(run?.status) ??
        verb(action, {});
      return {
        subject: `${repoName}@${(nonBlankStringOrNull(run?.head_sha) ?? "").slice(0, 7)}`,
        summary: `Check ${nonBlankStringOrNull(run?.name) ?? "run"} ${outcome} in ${repoName}`,
        url: nonBlankStringOrNull(run?.html_url),
        data: compact({ ...base, check_run: run }),
      };
    }
    case "check_suite": {
      const suite = checkSuite(payload.check_suite);
      const outcome =
        nonBlankStringOrNull(suite?.conclusion) ??
        nonBlankStringOrNull(suite?.status) ??
        verb(action, {});
      return {
        subject: `${repoName}@${nonBlankStringOrNull(suite?.head_branch) ?? (nonBlankStringOrNull(suite?.head_sha) ?? "").slice(0, 7)}`,
        summary: `Checks ${outcome} on ${nonBlankStringOrNull(suite?.head_branch) ?? "a commit"} in ${repoName}`,
        url: nonBlankStringOrNull(repo?.html_url),
        data: compact({ ...base, check_suite: suite }),
      };
    }
    case "workflow_run": {
      const run = workflowRun(payload.workflow_run);
      const outcome =
        action === "completed"
          ? (nonBlankStringOrNull(run?.conclusion) ?? "finished")
          : verb(action, {});
      return {
        subject: `${repoName}@${nonBlankStringOrNull(run?.head_branch) ?? "?"}`,
        summary: `Workflow ${nonBlankStringOrNull(run?.name) ?? "run"} ${outcome} on ${nonBlankStringOrNull(run?.head_branch) ?? "a branch"} in ${repoName}`,
        url: nonBlankStringOrNull(run?.html_url),
        data: compact({ ...base, workflow_run: run }),
      };
    }
    case "release": {
      const found = release(payload.release);
      return {
        subject: `${repoName}@${nonBlankStringOrNull(found?.tag_name) ?? "?"}`,
        summary: `Release ${nonBlankStringOrNull(found?.name) ?? nonBlankStringOrNull(found?.tag_name) ?? ""} ${verb(action, {})} in ${repoName}`,
        url: nonBlankStringOrNull(found?.html_url),
        data: compact({ ...base, release: found }),
      };
    }
    default:
      return {
        subject: repo ? repoName : null,
        summary: `GitHub ${event.replaceAll("_", " ")}${action ? ` ${action.replaceAll("_", " ")}` : ""}${repo ? ` in ${repoName}` : ""}`,
        url: nonBlankStringOrNull(repo?.html_url),
        data: compact(base),
      };
  }
}

function actorKind(payload: Json, ownLogins: ReadonlySet<string>): EventActorKind {
  const sender = recordOrNull(payload.sender);
  const name = nonBlankStringOrNull(sender?.login);
  if (!name) return "unknown";
  if (ownLogins.has(name.toLowerCase())) return "opengeni";
  return nonBlankStringOrNull(sender?.type) === "Bot" ? "bot" : "person";
}

/** GitHub events that are about the installation itself, not something in a repository. */
export const GITHUB_INSTALLATION_EVENTS = new Set([
  "installation",
  "installation_repositories",
  "installation_target",
  "github_app_authorization",
]);

/** Verify GitHub's `X-Hub-Signature-256` over the exact raw body. */
export function verifyGitHubWebhook(input: {
  secret: string;
  headers: Headers;
  body: Uint8Array;
}): boolean {
  return verifyHexBodyHmac({
    secret: input.secret,
    signature: input.headers.get("x-hub-signature-256"),
    body: input.body,
  });
}

export function parseGitHubPayload(raw: Uint8Array): Json {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    throw new WebhookBodyError("The body is not JSON");
  }
  const found = recordOrNull(parsed);
  if (!found) throw new WebhookBodyError("The body is not a JSON object");
  return found;
}

/**
 * One verified GitHub delivery as events. `ownLogins` are the logins of
 * Opengeni's own GitHub Apps (`slug[bot]`), whose events are marked as
 * Opengeni's so triggers skip them unless they opt in.
 */
export function readGitHubDelivery(input: {
  headers: Headers;
  body: Uint8Array;
  receivedAt: Date;
  ownLogins: ReadonlySet<string>;
}): WebhookAdapterReading {
  const event = input.headers.get("x-github-event")?.trim() ?? "";
  if (!/^[a-z_]{1,64}$/u.test(event)) {
    throw new WebhookBodyError("The delivery has no X-GitHub-Event header");
  }
  if (event === "ping") return { kind: "ignored", reason: "GitHub checked that the webhook works" };
  if (GITHUB_INSTALLATION_EVENTS.has(event)) {
    return { kind: "ignored", reason: "A change to the GitHub App's installation" };
  }
  const payload = parseGitHubPayload(input.body);
  const rawAction = nonBlankStringOrNull(payload.action);
  const action = rawAction && /^[a-z_]{1,64}$/u.test(rawAction) ? rawAction : null;
  const type = action ? `${event}.${action}` : event;
  const shaped = shape(event, action, payload);
  const mentioned = commentMentionsOwnApp(payload, input.ownLogins);
  if (mentioned !== null) {
    const shapedComment = recordOrNull(shaped.data.comment);
    if (shapedComment) {
      shaped.data = { ...shaped.data, comment: { ...shapedComment, mentions_app: mentioned } };
    }
  }
  const sender = nonBlankStringOrNull(recordOrNull(payload.sender)?.login);
  const normalized: NormalizedEventInput = {
    externalId: input.headers.get("x-github-delivery")?.trim() || null,
    type,
    occurredAt: shaped.occurredAt ?? input.receivedAt,
    subject: shaped.subject,
    summary: oneLine(shaped.summary, 300),
    url: shaped.url,
    actor: { kind: actorKind(payload, input.ownLogins), name: sender },
    data: shaped.data,
  };
  return { kind: "events", events: [normalized] };
}

/**
 * Whether a comment @mentions Opengeni's own GitHub App (`@slug` or
 * `@slug[bot]`), read from the whole body before it is shortened. A mention
 * in code or a quoted reply doesn't count, so quoting a request doesn't ask
 * again. Null when the delivery carries no comment.
 */
function commentMentionsOwnApp(payload: Json, ownLogins: ReadonlySet<string>): boolean | null {
  const found = recordOrNull(payload.comment);
  if (!found) return null;
  const said = (nonBlankStringOrNull(found.body) ?? "")
    .replace(/^ {0,3}(```|~~~)[^\n]*\n[\s\S]*?(^ {0,3}\1[^\n]*$|(?![\s\S]))/gmu, "")
    .replace(/`+[^`]*`+/gu, "")
    .replace(/^ {0,3}>.*$/gmu, "");
  for (const own of ownLogins) {
    const slug = own.endsWith("[bot]") ? own.slice(0, -"[bot]".length) : own;
    if (!slug) continue;
    const escaped = slug.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    if (new RegExp(`(^|[^\\w@/.-])@${escaped}(\\[bot\\])?(?![\\w-])`, "iu").test(said)) {
      return true;
    }
  }
  return false;
}

/** The installation a delivery is for, if any. */
export function githubDeliveryInstallationId(payload: Json): number | null {
  const id = readPath(payload, "installation.id");
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * An event read from GitHub's REST API instead of a webhook ("GitHub (your
 * connection)"), shaped exactly like the webhook delivery GitHub would have
 * sent, so the same triggers and conditions match it. `payload` holds what
 * the webhook would carry: `repository`, `pull_request` or `release`, and
 * `sender`.
 */
export function githubReadEvent(input: {
  event: "pull_request" | "release";
  action: string;
  payload: Json;
  externalId: string;
  occurredAt: Date;
}): NormalizedEventInput {
  const shaped = shape(input.event, input.action, input.payload);
  return {
    externalId: input.externalId,
    type: `${input.event}.${input.action}`,
    occurredAt: shaped.occurredAt ?? input.occurredAt,
    subject: shaped.subject,
    summary: oneLine(shaped.summary, 300),
    url: shaped.url,
    actor: { kind: actorKind(input.payload, new Set()), name: login(input.payload.sender) },
    data: shaped.data,
  };
}

/** The event types "GitHub (your connection)" reads: merges and releases. */
export const GITHUB_READ_EVENT_TYPES = ["pull_request.closed", "release.published"] as const;

/** "GitHub (your connection)"'s event types; see GITHUB_READ_EVENT_TYPES. */
export function githubReadEventTypeCatalog(): EventTypeDescriptor[] {
  const wanted = new Set<string>(GITHUB_READ_EVENT_TYPES);
  return githubEventTypeCatalog([], null).filter((entry) => wanted.has(entry.type));
}

/** The repository a delivery is about, if any. */
export function githubDeliveryRepositoryId(payload: Json): number | null {
  const id = readPath(payload, "repository.id");
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : null;
}

type CatalogEntry = {
  type: string;
  description: string;
  fields?: Array<[string, string]>;
};

const REPOSITORY_FIELD: [string, string] = [
  "data.repository.full_name",
  "The repository, such as acme/api",
];
const SENDER_FIELD: [string, string] = ["data.sender", "The GitHub login that caused the event"];
const PULL_REQUEST_FIELDS: Array<[string, string]> = [
  REPOSITORY_FIELD,
  ["data.pull_request.number", "The pull request number"],
  ["data.pull_request.base.ref", "The branch it merges into, such as main"],
  ["data.pull_request.head.ref", "The branch with the changes"],
  ["data.pull_request.draft", "Whether it is a draft"],
  ["data.pull_request.labels", "Its label names"],
  ["data.pull_request.user", "Who opened it"],
  SENDER_FIELD,
];
const ISSUE_FIELDS: Array<[string, string]> = [
  REPOSITORY_FIELD,
  ["data.issue.number", "The issue number"],
  ["data.issue.labels", "Its label names"],
  ["data.issue.assignees", "Who it is assigned to"],
  ["data.issue.user", "Who opened it"],
  SENDER_FIELD,
];

/** The catalog's fields that aren't text, so a condition on one gets a value it can match. */
export const GITHUB_FIELD_KINDS: Readonly<Record<string, EventFieldKind>> = {
  "data.pull_request.number": "number",
  "data.pull_request.draft": "boolean",
  "data.pull_request.merged": "boolean",
  "data.pull_request.labels": "list",
  "data.issue.number": "number",
  "data.issue.labels": "list",
  "data.issue.assignees": "list",
  "data.issue.pull_request": "boolean",
  "data.comment.mentions_app": "boolean",
  "data.forced": "boolean",
};

const GITHUB_TYPES: CatalogEntry[] = [
  {
    type: "pull_request.opened",
    description: "A pull request was opened",
    fields: PULL_REQUEST_FIELDS,
  },
  {
    type: "pull_request.closed",
    description: "A pull request was merged or closed",
    fields: [...PULL_REQUEST_FIELDS, ["data.pull_request.merged", "true when it was merged"]],
  },
  {
    type: "pull_request.reopened",
    description: "A pull request was reopened",
    fields: PULL_REQUEST_FIELDS,
  },
  {
    type: "pull_request.synchronize",
    description: "New commits were pushed to a pull request",
    fields: PULL_REQUEST_FIELDS,
  },
  {
    type: "pull_request.ready_for_review",
    description: "A draft pull request was marked ready for review",
    fields: PULL_REQUEST_FIELDS,
  },
  {
    type: "pull_request.review_requested",
    description: "Someone was asked to review a pull request",
    fields: [...PULL_REQUEST_FIELDS, ["data.requested_reviewer", "Who was asked"]],
  },
  {
    type: "pull_request.labeled",
    description: "A label was added to a pull request",
    fields: [...PULL_REQUEST_FIELDS, ["data.label", "The label that was added"]],
  },
  {
    type: "pull_request_review.submitted",
    description: "A pull request review was submitted",
    fields: [
      REPOSITORY_FIELD,
      ["data.review.state", "approved, changes_requested or commented"],
      ["data.review.user", "The reviewer"],
      ["data.pull_request.number", "The pull request number"],
    ],
  },
  {
    type: "pull_request_review_comment.created",
    description: "Someone commented on a pull request's code",
    fields: [
      REPOSITORY_FIELD,
      ["data.comment.path", "The file the comment is on"],
      ["data.comment.user", "Who commented"],
      ["data.comment.author_association", "OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR or NONE"],
      ["data.comment.mentions_app", "true when the comment @mentions Opengeni's GitHub App"],
      ["data.comment.body", "The comment text"],
      ["data.pull_request.number", "The pull request number"],
    ],
  },
  { type: "issues.opened", description: "An issue was opened", fields: ISSUE_FIELDS },
  { type: "issues.closed", description: "An issue was closed", fields: ISSUE_FIELDS },
  { type: "issues.reopened", description: "An issue was reopened", fields: ISSUE_FIELDS },
  {
    type: "issues.assigned",
    description: "An issue was assigned",
    fields: [...ISSUE_FIELDS, ["data.assignee", "Who it was assigned to"]],
  },
  {
    type: "issues.labeled",
    description: "A label was added to an issue",
    fields: [...ISSUE_FIELDS, ["data.label", "The label that was added"]],
  },
  {
    type: "issue_comment.created",
    description: "Someone commented on an issue or pull request",
    fields: [
      REPOSITORY_FIELD,
      ["data.issue.number", "The issue or pull request number"],
      ["data.issue.pull_request", "true when the comment is on a pull request"],
      ["data.comment.user", "Who commented"],
      ["data.comment.author_association", "OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR or NONE"],
      ["data.comment.mentions_app", "true when the comment @mentions Opengeni's GitHub App"],
      ["data.comment.body", "The comment text"],
    ],
  },
  {
    type: "push",
    description: "Commits were pushed to a branch or tag",
    fields: [
      REPOSITORY_FIELD,
      ["data.branch", "The branch, such as main"],
      ["data.forced", "true for a force push"],
      ["data.pusher", "Who pushed"],
    ],
  },
  {
    type: "check_run.completed",
    description: "A check finished",
    fields: [
      REPOSITORY_FIELD,
      ["data.check_run.name", "The check's name"],
      ["data.check_run.conclusion", "success, failure, cancelled, timed_out and so on"],
    ],
  },
  {
    type: "check_suite.completed",
    description: "All checks on a commit finished",
    fields: [
      REPOSITORY_FIELD,
      ["data.check_suite.conclusion", "success, failure and so on"],
      ["data.check_suite.head_branch", "The branch"],
    ],
  },
  {
    type: "workflow_run.completed",
    description: "A GitHub Actions workflow run finished",
    fields: [
      REPOSITORY_FIELD,
      ["data.workflow_run.name", "The workflow's name"],
      ["data.workflow_run.conclusion", "success, failure, cancelled and so on"],
      ["data.workflow_run.head_branch", "The branch it ran on"],
    ],
  },
  {
    type: "release.published",
    description: "A release was published",
    fields: [REPOSITORY_FIELD, ["data.release.tag_name", "The release tag"]],
  },
];

/** The GitHub App webhook event (`X-GitHub-Event`) behind an event type. */
export function githubAppEventFor(type: string): string {
  return type.split(".")[0]!;
}

/**
 * A GitHub source's event types: the known ones, then any other type it
 * delivered recently. With the App's subscribed events known, types the App
 * is not subscribed to are shown as unavailable with what to change.
 */
export function githubEventTypeCatalog(
  recent: ReadonlyArray<{ type: string; count: number }>,
  subscribedEvents: ReadonlySet<string> | null,
): EventTypeDescriptor[] {
  const descriptor = (entry: CatalogEntry): EventTypeDescriptor => {
    const appEvent = githubAppEventFor(entry.type);
    const available = subscribedEvents === null || subscribedEvents.has(appEvent);
    return {
      type: entry.type,
      description: entry.description,
      fields: (entry.fields ?? []).map(([field, description]) => ({ field, description })),
      argumentsSchema: null,
      available,
      unavailableReason: available
        ? null
        : `The GitHub App isn't subscribed to "${appEvent}" events. Turn them on in the App's Permissions & events settings.`,
      unavailableReasonCode: available ? null : "github_event_not_subscribed",
      unavailableReasonDetail: available ? null : appEvent,
    };
  };
  const known = GITHUB_TYPES.map(descriptor);
  const seen = new Set(known.map((entry) => entry.type));
  const observed = recent
    .filter((entry) => !seen.has(entry.type))
    .map((entry) =>
      descriptor({
        type: entry.type,
        description: `Received ${entry.count} time${entry.count === 1 ? "" : "s"} recently`,
      }),
    );
  return [...known, ...observed];
}

/** Logins of Opengeni's own GitHub Apps, whose events are Opengeni's. */
export function githubOwnLogins(slugs: ReadonlyArray<string | undefined>): Set<string> {
  return new Set(
    slugs.flatMap((slug) => (slug?.trim() ? [`${slug.trim().toLowerCase()}[bot]`] : [])),
  );
}
