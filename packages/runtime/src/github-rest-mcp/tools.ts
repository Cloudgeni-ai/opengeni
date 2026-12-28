import type { MCPServer } from "@openai/agents";
import {
  type LocalMcpBridgeDescriptor,
  defineLocalMcpBridgeDescriptor,
} from "@opengeni/capabilities";
import { GITHUB_REST_WRITE_TOOL_NAMES } from "@opengeni/contracts";
import { GITHUB_REST_API_ORIGIN, LOG_MAX_BYTES, MAX_PAGE_SIZE, MAX_TEXT } from "./constants";

export type GitHubTool = Awaited<ReturnType<MCPServer["listTools"]>>[number];

export const GITHUB_REST_MCP_APP_DESCRIPTOR = githubDescriptor("github-rest-workspace-app", "host");

export const GITHUB_REST_MCP_PERSONAL_DESCRIPTOR = githubDescriptor(
  "github-rest-personal-oauth",
  "connection",
);

/** Reads that name no repository; offered only with account authority. */
export const GITHUB_REST_ACCOUNT_TOOL_NAMES = Object.freeze([
  "organizations_list",
  "owner_repositories_list",
] as const);

/** Tools that do not take one repository argument. */
export const GITHUB_REST_REPOSITORYLESS_TOOL_NAMES = Object.freeze([
  "repositories_list",
  ...GITHUB_REST_ACCOUNT_TOOL_NAMES,
] as const);

export const ACCOUNT_TOOLS = new Set<string>(GITHUB_REST_ACCOUNT_TOOL_NAMES);

/**
 * The policy action of personal-GitHub requests that are hard to undo
 * (settings, secrets, environments, deletions, tag and default-branch
 * rewrites, unrecognised writes). It is not a tool: the `gh` and Git gateway
 * applies it next to the matching tool's policy. Without a choice it asks.
 */
export const GITHUB_SENSITIVE_REQUEST_POLICY_NAME = "github_sensitive_request";

const WRITE_TOOLS = new Set<string>(GITHUB_REST_WRITE_TOOL_NAMES);

export function githubRestToolIsMutation(toolName: string): boolean {
  return WRITE_TOOLS.has(toolName);
}

export const GITHUB_REST_MCP_TOOLS: GitHubTool[] = [
  tool("repositories_list", "List the GitHub repositories accepted for this task and actor.", {}),
  tool("repository_get", "Get bounded repository metadata.", repositoryProperties()),
  tool("branches_list", "List branches with bounded pagination.", {
    ...repositoryProperties(),
    limit: integer(1, MAX_PAGE_SIZE),
    page: integer(1, 100),
  }),
  tool(
    "ref_get",
    "Get one exact Git ref.",
    {
      ...repositoryProperties(),
      ref: stringProperty("Git ref such as heads/main.", 512),
    },
    ["repository", "ref"],
  ),
  tool(
    "file_get",
    "Read one repository file or directory at an exact ref.",
    {
      ...repositoryProperties(),
      path: stringProperty("Repository-relative path.", 4_096),
      ref: stringProperty("Branch, tag, or commit. Defaults to the accepted resource ref.", 512),
    },
    ["repository", "path"],
  ),
  tool("issues_list", "List issues with bounded pagination.", {
    ...repositoryProperties(),
    state: enumProperty(["open", "closed", "all"]),
    limit: integer(1, MAX_PAGE_SIZE),
    page: integer(1, 100),
  }),
  tool(
    "issue_get",
    "Get one issue.",
    {
      ...repositoryProperties(),
      issueNumber: integer(1, Number.MAX_SAFE_INTEGER),
    },
    ["repository", "issueNumber"],
  ),
  tool("pull_requests_list", "List pull requests with bounded pagination.", {
    ...repositoryProperties(),
    state: enumProperty(["open", "closed", "all"]),
    sort: {
      description: "Order by created (default) or by last update (updated).",
      ...enumProperty(["created", "updated"]),
    },
    direction: {
      description: "desc (default) or asc.",
      ...enumProperty(["desc", "asc"]),
    },
    limit: integer(1, MAX_PAGE_SIZE),
    page: integer(1, 100),
  }),
  tool(
    "pull_request_get",
    "Get one pull request.",
    {
      ...repositoryProperties(),
      pullNumber: integer(1, Number.MAX_SAFE_INTEGER),
    },
    ["repository", "pullNumber"],
  ),
  tool(
    "pull_request_reviews_list",
    "List reviews on a pull request with bounded pagination.",
    {
      ...repositoryProperties(),
      pullNumber: integer(1, Number.MAX_SAFE_INTEGER),
      limit: integer(1, MAX_PAGE_SIZE),
      page: integer(1, 100),
    },
    ["repository", "pullNumber"],
  ),
  tool("checks_summary", "Summarize check runs and commit statuses for one ref.", {
    ...repositoryProperties(),
    ref: stringProperty("Branch, tag, or commit. Defaults to the accepted resource ref.", 512),
  }),
  tool(
    "code_search",
    "Search code only inside one accepted repository.",
    {
      ...repositoryProperties(),
      query: stringProperty("GitHub code-search query, without a repo qualifier.", 512),
      limit: integer(1, 20),
      page: integer(1, 10),
    },
    ["repository", "query"],
  ),
  tool("workflow_runs_list", "List GitHub Actions workflow runs, newest first.", {
    ...repositoryProperties(),
    workflow: stringProperty("Workflow file name (ci.yml) or numeric id.", 256),
    branch: stringProperty("Head branch.", 512),
    pullNumber: {
      ...integer(1, Number.MAX_SAFE_INTEGER),
      description: "Runs for this pull request's current head commit.",
    },
    headSha: stringProperty("Exact head commit SHA.", 40),
    event: stringProperty("Triggering event, such as push or pull_request.", 64),
    status: {
      description: "A run status or conclusion.",
      ...enumProperty([
        "queued",
        "in_progress",
        "completed",
        "requested",
        "waiting",
        "pending",
        "success",
        "failure",
        "cancelled",
        "skipped",
        "timed_out",
        "action_required",
        "neutral",
        "stale",
      ]),
    },
    limit: integer(1, MAX_PAGE_SIZE),
    page: integer(1, 100),
  }),
  tool(
    "workflow_run_get",
    "Get one workflow run with its jobs and their steps.",
    {
      ...repositoryProperties(),
      runId: integer(1, Number.MAX_SAFE_INTEGER),
      attempt: integer(1, 1_000),
    },
    ["repository", "runId"],
  ),
  tool(
    "workflow_job_logs_get",
    "Read one workflow job's log. Returns the end of the log by default. To read further, pass offset = nextOffset; to read earlier, pass offset = max(0, startByte - maxBytes). totalBytes is null when the log's length is unknown.",
    {
      ...repositoryProperties(),
      jobId: integer(1, Number.MAX_SAFE_INTEGER),
      offset: {
        type: "integer",
        minimum: 0,
        maximum: Number.MAX_SAFE_INTEGER,
        description: "Byte to start from. Omit for the end of the log.",
      },
      maxBytes: integer(1_024, LOG_MAX_BYTES),
    },
    ["repository", "jobId"],
  ),
  tool(
    "organizations_list",
    "List the GitHub organizations the connected person can reach repositories in. complete is false when there were too many repositories to look through.",
    {},
    [],
  ),
  tool(
    "owner_repositories_list",
    "List repositories of one GitHub user or organization that the connected person can see, optionally filtered by name.",
    {
      owner: stringProperty("User or organization login.", 39),
      filter: stringProperty("Text the repository name must contain.", 100),
      limit: integer(1, 100),
      page: integer(1, 100),
    },
    ["owner"],
  ),
  mutationTool(
    "ref_create",
    "Create a new Git ref from an exact commit SHA.",
    {
      ...repositoryProperties(),
      ref: stringProperty("Full ref beginning with refs/heads/.", 512),
      sha: stringProperty("Exact 40-character commit SHA.", 40),
    },
    ["repository", "ref", "sha"],
  ),
  mutationTool(
    "issue_create",
    "Create an issue.",
    {
      ...repositoryProperties(),
      title: stringProperty("Issue title.", 256),
      body: stringProperty("Issue body.", MAX_TEXT),
      labels: stringArrayProperty(20, 128),
      assignees: stringArrayProperty(20, 128),
    },
    ["repository", "title"],
  ),
  mutationTool(
    "issue_update",
    "Update an issue's title, body, state, labels, or assignees.",
    {
      ...repositoryProperties(),
      issueNumber: integer(1, Number.MAX_SAFE_INTEGER),
      title: stringProperty("Replacement issue title.", 256),
      body: stringProperty("Replacement issue body.", MAX_TEXT),
      state: enumProperty(["open", "closed"]),
      labels: stringArrayProperty(20, 128),
      assignees: stringArrayProperty(20, 128),
    },
    ["repository", "issueNumber"],
  ),
  mutationTool(
    "issue_comment",
    "Comment on an issue.",
    {
      ...repositoryProperties(),
      issueNumber: integer(1, Number.MAX_SAFE_INTEGER),
      body: stringProperty("Comment body.", MAX_TEXT),
    },
    ["repository", "issueNumber", "body"],
  ),
  mutationTool(
    "pull_request_create",
    "Create a pull request.",
    {
      ...repositoryProperties(),
      title: stringProperty("Pull request title.", 256),
      head: stringProperty("Source branch or owner:branch.", 512),
      base: stringProperty("Target branch.", 512),
      body: stringProperty("Pull request body.", MAX_TEXT),
      draft: { type: "boolean" },
    },
    ["repository", "title", "head", "base"],
  ),
  mutationTool(
    "pull_request_update",
    "Update a pull request's title, body, state, or base.",
    {
      ...repositoryProperties(),
      pullNumber: integer(1, Number.MAX_SAFE_INTEGER),
      title: stringProperty("Replacement pull request title.", 256),
      body: stringProperty("Replacement pull request body.", MAX_TEXT),
      state: enumProperty(["open", "closed"]),
      base: stringProperty("Replacement target branch.", 512),
    },
    ["repository", "pullNumber"],
  ),
  mutationTool(
    "pull_request_comment",
    "Comment on a pull request conversation.",
    {
      ...repositoryProperties(),
      pullNumber: integer(1, Number.MAX_SAFE_INTEGER),
      body: stringProperty("Comment body.", MAX_TEXT),
    },
    ["repository", "pullNumber", "body"],
  ),
  mutationTool(
    "pull_request_request_review",
    "Request reviewers for a pull request.",
    {
      ...repositoryProperties(),
      pullNumber: integer(1, Number.MAX_SAFE_INTEGER),
      reviewers: stringArrayProperty(20, 128),
      teamReviewers: stringArrayProperty(20, 128),
    },
    ["repository", "pullNumber"],
  ),
  mutationTool(
    "pull_request_review_submit",
    "Submit a comment, approval, or change request as the connected GitHub user.",
    {
      ...repositoryProperties(),
      pullNumber: integer(1, Number.MAX_SAFE_INTEGER),
      event: enumProperty(["COMMENT", "APPROVE", "REQUEST_CHANGES"]),
      body: stringProperty("Review summary.", MAX_TEXT),
      commitId: stringProperty("Optional exact commit SHA to review.", 40),
    },
    ["repository", "pullNumber", "event"],
  ),
  destructiveMutationTool(
    "pull_request_merge",
    "Merge a pull request as the connected GitHub user.",
    {
      ...repositoryProperties(),
      pullNumber: integer(1, Number.MAX_SAFE_INTEGER),
      method: enumProperty(["merge", "squash", "rebase"]),
      expectedHeadSha: stringProperty("Optional exact expected head commit SHA.", 40),
      commitTitle: stringProperty("Optional merge commit title.", 256),
      commitMessage: stringProperty("Optional merge commit message.", MAX_TEXT),
    },
    ["repository", "pullNumber"],
  ),
];

function githubDescriptor(
  adapterId: string,
  authority: "host" | "connection",
): LocalMcpBridgeDescriptor {
  return defineLocalMcpBridgeDescriptor({
    adapterId,
    providerId: "github",
    catalogIdentity: "api:github-app",
    authority,
    toolSurface: "static_reviewed",
    mutationReplay: "safe_reads_only",
    destinations: [{ origin: GITHUB_REST_API_ORIGIN, pathPrefix: "/" }],
  });
}

function tool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[] = name === "repositories_list" ? [] : ["repository"],
): GitHubTool {
  return {
    name,
    description,
    inputSchema: {
      type: "object",
      properties,
      required,
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
  } as GitHubTool;
}

function mutationTool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
): GitHubTool {
  return {
    ...tool(
      name,
      `${description} This external write follows the task's GitHub action policy.`,
      properties,
      required,
    ),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
  } as GitHubTool;
}

function destructiveMutationTool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
): GitHubTool {
  const entry = mutationTool(name, description, properties, required);
  return {
    ...entry,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    },
  } as GitHubTool;
}

function repositoryProperties() {
  return {
    repository: stringProperty("Exact owner/name from repositories_list.", 256),
  };
}

export function stringProperty(description: string, maxLength: number) {
  return { type: "string", minLength: 1, maxLength, description };
}

function stringArrayProperty(maxItems: number, maxLength: number) {
  return {
    type: "array",
    maxItems,
    items: { type: "string", minLength: 1, maxLength },
  };
}

function integer(minimum: number, maximum: number) {
  return { type: "integer", minimum, maximum };
}

function enumProperty(values: readonly string[]) {
  return { type: "string", enum: [...values] };
}
