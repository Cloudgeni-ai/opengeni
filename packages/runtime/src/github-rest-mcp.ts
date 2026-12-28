import type { LocalMcpBridgeDescriptor, LocalMcpBridgeServer } from "@opengeni/capabilities";
import { GITHUB_REST_TOOL_NAMES } from "@opengeni/contracts";
import { type FetchLike, readResponseJsonBounded } from "@opengeni/network";
import {
  compact,
  encodeGitRef,
  encodeRepositoryPath,
  optionalBoolean,
  optionalEnum,
  optionalPositiveInteger,
  optionalSha,
  optionalString,
  optionalStringArray,
  optionalText,
  positiveInteger,
  repositoryPath,
  requireMutationFields,
  requiredBranchRef,
  requiredSha,
  requiredString,
  requiredText,
  reviewSubmissionBody,
} from "./github-rest-mcp/arguments";
import {
  type GitHubRestMcpServerOptions,
  type GitHubRestRepository,
  type GitHubRestResolvedAuthority,
  assertGitHubDestination,
  assertRepository,
  assertResolvedAuthority,
} from "./github-rest-mcp/authority";
import {
  CHECKS_PAGE_SIZE,
  CHECKS_SCAN_PAGES,
  CHECKS_SUMMARY_ITEMS,
  GITHUB_API_VERSION,
  GITHUB_REST_API_ORIGIN,
  LOG_DEFAULT_BYTES,
  LOG_MAX_BYTES,
  MAX_PAGE_SIZE,
  MAX_TEXT,
  ORGANIZATION_SCAN_PAGES,
  REQUEST_TIMEOUT_MS,
  RESPONSE_MAX_BYTES,
} from "./github-rest-mcp/constants";
import {
  GitHubRestAuthorityError,
  GitHubRestInputError,
  GitHubRestMutationNotExecutedError,
  GitHubRestMutationOutcomeUnknownError,
  GitHubRestProviderError,
  GitHubRestRepositoryDetachedError,
  connectorErrorResult,
  providerError,
  safeErrorMessage,
  safeTransportMessage,
} from "./github-rest-mcp/errors";
import {
  projectAcceptedRepository,
  projectBranch,
  projectCheckRun,
  projectCodeSearch,
  projectComment,
  projectContent,
  projectIssue,
  projectListedRepository,
  projectMerge,
  projectPullRequest,
  projectRef,
  projectRepository,
  projectReview,
  projectReviewRequest,
  projectStatus,
  projectWorkflowJob,
  projectWorkflowRun,
} from "./github-rest-mcp/projections";
import {
  type GitHubProviderResult,
  headersRecord,
  objectRecord,
  optionalOutputString,
  optionalQuery,
  outputInteger,
  projectRateLimit,
  resultEnvelope,
  safeHeader,
  safeIdentity,
} from "./github-rest-mcp/responses";
import {
  ACCOUNT_TOOLS,
  GITHUB_REST_MCP_APP_DESCRIPTOR,
  GITHUB_REST_MCP_PERSONAL_DESCRIPTOR,
  GITHUB_REST_MCP_TOOLS,
  type GitHubTool,
  githubRestToolIsMutation,
  stringProperty,
} from "./github-rest-mcp/tools";
import {
  contentRangeTotal,
  parseContentRange,
  readLogWindow,
  readRangedLogWindow,
} from "./github-rest-mcp/workflow-logs";

// The built-in GitHub tools' names live in contracts so the agent page can
// list them for Can use; they are re-exported here unchanged.
export {
  GITHUB_REST_READ_TOOL_NAMES,
  GITHUB_REST_TOOL_NAMES,
  GITHUB_REST_WRITE_TOOL_NAMES,
} from "@opengeni/contracts";
export {
  type GitHubRestAuthorityKind,
  type GitHubRestRepository,
  type GitHubRestResolvedAuthority,
  type GitHubRestMcpServerOptions,
  GITHUB_REST_INTERNAL_TIMEOUT_MS,
  githubRestInternalServerConfig,
  githubRestBearerHeaders,
  githubRestGetter,
  personalGitHubRestCacheScope,
} from "./github-rest-mcp/authority";
export {
  GITHUB_REST_API_ORIGIN,
  GITHUB_REST_MCP_APP_SERVER_ID,
  GITHUB_REST_MCP_PERSONAL_SERVER_ID,
} from "./github-rest-mcp/constants";
export {
  GitHubRestInputError,
  GitHubRestAuthorityError,
  GitHubRestRepositoryDetachedError,
  GitHubRestProviderError,
  GitHubRestMutationNotExecutedError,
  GitHubRestMutationOutcomeUnknownError,
  githubRestConnectorActionOutcome,
} from "./github-rest-mcp/errors";
export {
  GITHUB_REST_MCP_APP_DESCRIPTOR,
  GITHUB_REST_MCP_PERSONAL_DESCRIPTOR,
  GITHUB_REST_ACCOUNT_TOOL_NAMES,
  GITHUB_REST_REPOSITORYLESS_TOOL_NAMES,
  GITHUB_SENSITIVE_REQUEST_POLICY_NAME,
  githubRestToolIsMutation,
  GITHUB_REST_MCP_TOOLS,
} from "./github-rest-mcp/tools";
export { readRangedLogWindow, readLogWindow } from "./github-rest-mcp/workflow-logs";

/** At most this many entries, with the ones that did not succeed kept first when some are left out. */
function unsuccessfulFirst<T>(items: T[], state: (item: T) => string | null): T[] {
  if (items.length <= CHECKS_SUMMARY_ITEMS) return items;
  const succeeded = (item: T) => ["success", "neutral", "skipped"].includes(state(item) ?? "");
  return [
    ...items.filter((item) => !succeeded(item)),
    ...items.filter((item) => succeeded(item)),
  ].slice(0, CHECKS_SUMMARY_ITEMS);
}

function countBy<T>(items: T[], state: (item: T) => string | null): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) {
    const key = state(item) ?? "unknown";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

export class GitHubRestMcpServer implements LocalMcpBridgeServer {
  readonly name: string;
  readonly cacheToolsList = true;
  readonly bridge: LocalMcpBridgeDescriptor;
  private readonly fetchImpl: FetchLike;
  private readonly repositoriesByName: ReadonlyMap<string, GitHubRestRepository>;

  constructor(private readonly options: GitHubRestMcpServerOptions) {
    if (
      (options.repositories.length === 0 && !options.resolveRepository) ||
      options.repositories.length > 100
    ) {
      throw new Error("GitHub REST bridge requires 1-100 accepted repositories");
    }
    const byName = new Map<string, GitHubRestRepository>();
    for (const repository of options.repositories) {
      assertRepository(repository, options.authorityKind);
      const key = repository.fullName.toLowerCase();
      if (byName.has(key))
        throw new Error("GitHub REST bridge repository identities must be unique");
      byName.set(key, Object.freeze({ ...repository }));
    }
    this.repositoriesByName = byName;
    this.name = `opengeni-github-rest-${safeIdentity(options.serverId)}`;
    this.bridge =
      options.authorityKind === "workspace_app"
        ? GITHUB_REST_MCP_APP_DESCRIPTOR
        : GITHUB_REST_MCP_PERSONAL_DESCRIPTOR;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  async connect(): Promise<void> {}
  async close(): Promise<void> {}
  async invalidateToolsCache(): Promise<void> {}

  async listTools(): Promise<GitHubTool[]> {
    return GITHUB_REST_MCP_TOOLS.filter(
      (entry) => this.options.account || !ACCOUNT_TOOLS.has(entry.name),
    ).map((entry) => {
      if (!this.options.resolveRepository) return { ...entry };
      if (entry.name === "repositories_list") {
        return {
          ...entry,
          description:
            "List the GitHub repositories attached to this task. Every other repository the connected person can access works too, by owner/name; find them with owner_repositories_list.",
        };
      }
      const schema = entry.inputSchema as { properties?: Record<string, unknown> };
      if (!schema.properties?.repository) return { ...entry };
      return {
        ...entry,
        inputSchema: {
          ...entry.inputSchema,
          properties: {
            ...schema.properties,
            repository: stringProperty(
              "Exact owner/name of any repository the person can access.",
              256,
            ),
          },
        },
      } as GitHubTool;
    });
  }

  async callTool(toolName: string, args: Record<string, unknown> | null): Promise<any> {
    return (await this.callToolResult(toolName, args)).content;
  }

  async callToolResult(
    toolName: string,
    args: Record<string, unknown> | null,
    meta?: Record<string, unknown> | null,
  ): Promise<any> {
    const operationId =
      meta && typeof meta.opengeniOperationId === "string" ? meta.opengeniOperationId : null;
    try {
      const output = await this.execute(toolName, args ?? {});
      return {
        content: [{ type: "text", text: JSON.stringify(output) }],
        structuredContent: output,
      };
    } catch (error) {
      if (error instanceof GitHubRestMutationOutcomeUnknownError) {
        if (operationId) {
          throw error;
        }
        return connectorErrorResult(error, "uncertain");
      }
      if (githubRestToolIsMutation(toolName)) {
        const mutationError = new GitHubRestMutationNotExecutedError(safeErrorMessage(error));
        if (operationId) {
          throw mutationError;
        }
        return connectorErrorResult(mutationError, "not_executed");
      }
      return {
        isError: true,
        content: [{ type: "text", text: safeErrorMessage(error) }],
      };
    }
  }

  private async execute(toolName: string, args: Record<string, unknown>): Promise<unknown> {
    if (!GITHUB_REST_TOOL_NAMES.includes(toolName as (typeof GITHUB_REST_TOOL_NAMES)[number])) {
      throw new GitHubRestInputError(`Unsupported GitHub tool: ${toolName}`);
    }
    if (toolName === "repositories_list") {
      const repositories = [];
      for (const repository of this.repositoriesByName.values()) {
        let authority: GitHubRestResolvedAuthority;
        try {
          authority = await this.options.resolveAuthority({
            serverId: this.options.serverId,
            toolName,
            destinationUrl: `${GITHUB_REST_API_ORIGIN}/repos/${repository.fullName}`,
            repository,
            write: false,
            forceRefresh: false,
          });
        } catch (error) {
          if (error instanceof GitHubRestRepositoryDetachedError) continue;
          throw error;
        }
        assertResolvedAuthority(repository, authority);
        if (authority.authorizeProviderRequest && !(await authority.authorizeProviderRequest())) {
          throw new GitHubRestAuthorityError("GitHub repository authority is no longer current");
        }
        repositories.push(projectAcceptedRepository(repository, authority.actor));
      }
      return this.options.resolveRepository
        ? { repositories, allRepositories: true }
        : { repositories };
    }
    if (ACCOUNT_TOOLS.has(toolName)) {
      return await this.executeAccount(toolName, args);
    }
    const repository = await this.repository(args.repository);
    switch (toolName) {
      case "workflow_runs_list":
        return await this.workflowRunsList(repository, args);
      case "workflow_run_get":
        return await this.workflowRunGet(repository, args);
      case "workflow_job_logs_get":
        return await this.workflowJobLogs(repository, args);
      case "repository_get":
        return await this.get(
          toolName,
          repository,
          `/repos/${repository.fullName}`,
          projectRepository,
        );
      case "branches_list":
        return await this.getList(
          toolName,
          repository,
          `/repos/${repository.fullName}/branches`,
          args,
          projectBranch,
        );
      case "ref_get":
        return await this.get(
          toolName,
          repository,
          `/repos/${repository.fullName}/git/ref/${encodeGitRef(requiredString(args.ref, "ref", 512))}`,
          projectRef,
        );
      case "file_get": {
        const path = repositoryPath(requiredString(args.path, "path", 4_096));
        const ref = optionalString(args.ref, "ref", 512) ?? repository.defaultRef;
        return await this.get(
          toolName,
          repository,
          `/repos/${repository.fullName}/contents/${encodeRepositoryPath(path)}?ref=${encodeURIComponent(ref)}`,
          projectContent,
        );
      }
      case "issues_list":
        return await this.getList(
          toolName,
          repository,
          `/repos/${repository.fullName}/issues`,
          args,
          projectIssue,
          {
            state: optionalEnum(args.state, "state", ["open", "closed", "all"]) ?? "open",
          },
          (value) => objectRecord(value).pull_request === undefined,
        );
      case "issue_get":
        return await this.get(
          toolName,
          repository,
          `/repos/${repository.fullName}/issues/${positiveInteger(args.issueNumber, "issueNumber")}`,
          projectIssue,
        );
      case "pull_requests_list":
        return await this.getList(
          toolName,
          repository,
          `/repos/${repository.fullName}/pulls`,
          args,
          projectPullRequest,
          {
            state: optionalEnum(args.state, "state", ["open", "closed", "all"]) ?? "open",
            ...optionalQuery("sort", optionalEnum(args.sort, "sort", ["created", "updated"])),
            // GitHub sorts by `updated` oldest first unless told otherwise;
            // keep the documented newest-first default for every sort.
            ...optionalQuery(
              "direction",
              optionalEnum(args.direction, "direction", ["desc", "asc"]) ??
                (args.sort === undefined || args.sort === null ? undefined : "desc"),
            ),
          },
        );
      case "pull_request_get":
        return await this.get(
          toolName,
          repository,
          `/repos/${repository.fullName}/pulls/${positiveInteger(args.pullNumber, "pullNumber")}`,
          projectPullRequest,
        );
      case "pull_request_reviews_list":
        return await this.getList(
          toolName,
          repository,
          `/repos/${repository.fullName}/pulls/${positiveInteger(args.pullNumber, "pullNumber")}/reviews`,
          args,
          projectReview,
        );
      case "checks_summary":
        return await this.checksSummary(repository, args);
      case "code_search":
        return await this.codeSearch(repository, args);
      case "ref_create":
        return await this.mutate(
          toolName,
          repository,
          `/repos/${repository.fullName}/git/refs`,
          "POST",
          {
            ref: requiredBranchRef(args.ref),
            sha: requiredSha(args.sha),
          },
          projectRef,
        );
      case "issue_create":
        return await this.mutate(
          toolName,
          repository,
          `/repos/${repository.fullName}/issues`,
          "POST",
          compact({
            title: requiredString(args.title, "title", 256),
            body: optionalText(args.body, "body", MAX_TEXT),
            labels: optionalStringArray(args.labels, "labels", 20, 128),
            assignees: optionalStringArray(args.assignees, "assignees", 20, 128),
          }),
          projectIssue,
        );
      case "issue_update":
        return await this.mutate(
          toolName,
          repository,
          `/repos/${repository.fullName}/issues/${positiveInteger(args.issueNumber, "issueNumber")}`,
          "PATCH",
          requireMutationFields(
            compact({
              title: optionalString(args.title, "title", 256),
              body: optionalText(args.body, "body", MAX_TEXT),
              state: optionalEnum(args.state, "state", ["open", "closed"]),
              labels: optionalStringArray(args.labels, "labels", 20, 128),
              assignees: optionalStringArray(args.assignees, "assignees", 20, 128),
            }),
          ),
          projectIssue,
        );
      case "issue_comment":
        return await this.mutate(
          toolName,
          repository,
          `/repos/${repository.fullName}/issues/${positiveInteger(args.issueNumber, "issueNumber")}/comments`,
          "POST",
          {
            body: requiredText(args.body, "body", MAX_TEXT),
          },
          projectComment,
        );
      case "pull_request_create":
        return await this.mutate(
          toolName,
          repository,
          `/repos/${repository.fullName}/pulls`,
          "POST",
          compact({
            title: requiredString(args.title, "title", 256),
            head: requiredString(args.head, "head", 512),
            base: requiredString(args.base, "base", 512),
            body: optionalText(args.body, "body", MAX_TEXT),
            draft: optionalBoolean(args.draft, "draft"),
          }),
          projectPullRequest,
        );
      case "pull_request_update":
        return await this.mutate(
          toolName,
          repository,
          `/repos/${repository.fullName}/pulls/${positiveInteger(args.pullNumber, "pullNumber")}`,
          "PATCH",
          requireMutationFields(
            compact({
              title: optionalString(args.title, "title", 256),
              body: optionalText(args.body, "body", MAX_TEXT),
              state: optionalEnum(args.state, "state", ["open", "closed"]),
              base: optionalString(args.base, "base", 512),
            }),
          ),
          projectPullRequest,
        );
      case "pull_request_comment":
        return await this.mutate(
          toolName,
          repository,
          `/repos/${repository.fullName}/issues/${positiveInteger(args.pullNumber, "pullNumber")}/comments`,
          "POST",
          {
            body: requiredText(args.body, "body", MAX_TEXT),
          },
          projectComment,
        );
      case "pull_request_request_review":
        return await this.mutate(
          toolName,
          repository,
          `/repos/${repository.fullName}/pulls/${positiveInteger(args.pullNumber, "pullNumber")}/requested_reviewers`,
          "POST",
          requireMutationFields(
            compact({
              reviewers: optionalStringArray(args.reviewers, "reviewers", 20, 128),
              team_reviewers: optionalStringArray(args.teamReviewers, "teamReviewers", 20, 128),
            }),
          ),
          projectReviewRequest,
        );
      case "pull_request_review_submit":
        return await this.mutate(
          toolName,
          repository,
          `/repos/${repository.fullName}/pulls/${positiveInteger(args.pullNumber, "pullNumber")}/reviews`,
          "POST",
          reviewSubmissionBody(args),
          projectReview,
        );
      case "pull_request_merge":
        return await this.mutate(
          toolName,
          repository,
          `/repos/${repository.fullName}/pulls/${positiveInteger(args.pullNumber, "pullNumber")}/merge`,
          "PUT",
          compact({
            merge_method: optionalEnum(args.method, "method", ["merge", "squash", "rebase"]),
            sha: optionalSha(args.expectedHeadSha, "expectedHeadSha"),
            commit_title: optionalString(args.commitTitle, "commitTitle", 256),
            commit_message: optionalText(args.commitMessage, "commitMessage", MAX_TEXT),
          }),
          projectMerge,
        );
    }
  }

  private async repository(value: unknown): Promise<GitHubRestRepository> {
    const requested = requiredString(value, "repository", 256);
    const repository = this.repositoriesByName.get(requested.toLowerCase());
    if (repository) return repository;
    if (this.options.resolveRepository && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(requested)) {
      const resolved = await this.options.resolveRepository(requested);
      if (resolved) {
        assertRepository(resolved, this.options.authorityKind);
        if (resolved.fullName.toLowerCase() !== requested.toLowerCase()) {
          throw new GitHubRestInputError(
            `GitHub knows this repository as ${resolved.fullName}; use that name`,
          );
        }
        return Object.freeze({ ...resolved });
      }
      throw new GitHubRestInputError(
        "GitHub has no repository by that name that the connected person can use",
      );
    }
    throw new GitHubRestInputError("Repository is outside the accepted GitHub resource set");
  }

  /**
   * Your GitHub holds the repo (and workflow) scope, and GitHub's organization list
   * needs read:org, so organizations come from the repositories the person
   * can reach as a member or collaborator.
   */
  private async listOrganizations(toolName: string): Promise<unknown> {
    const organizations = new Map<string, { id: number | null; login: string }>();
    let last: GitHubProviderResult | null = null;
    let complete = false;
    for (let page = 1; page <= ORGANIZATION_SCAN_PAGES; page += 1) {
      const url = new URL("/user/repos", GITHUB_REST_API_ORIGIN);
      url.searchParams.set("affiliation", "organization_member,collaborator");
      url.searchParams.set("per_page", "100");
      url.searchParams.set("page", String(page));
      last = await this.request(toolName, null, url, { method: "GET" }, true);
      if (!Array.isArray(last.payload)) {
        throw new GitHubRestProviderError("GitHub returned an invalid list response");
      }
      for (const repository of last.payload) {
        const owner = objectRecord(objectRecord(repository).owner);
        const login = optionalOutputString(owner.login, 128);
        if (owner.type !== "Organization" || !login) continue;
        organizations.set(login.toLowerCase(), { id: outputInteger(owner.id), login });
      }
      if (last.payload.length < 100) {
        complete = true;
        break;
      }
    }
    return resultEnvelope(
      {
        organizations: [...organizations.values()].sort((a, b) => a.login.localeCompare(b.login)),
        complete,
      },
      last!,
    );
  }

  private async executeAccount(toolName: string, args: Record<string, unknown>): Promise<unknown> {
    const limit = String(optionalPositiveInteger(args.limit, "limit", 100) ?? 30);
    const page = String(optionalPositiveInteger(args.page, "page", 100) ?? 1);
    if (toolName === "organizations_list") return await this.listOrganizations(toolName);
    const owner = requiredString(args.owner, "owner", 39);
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})$/u.test(owner)) {
      throw new GitHubRestInputError("owner must be a GitHub user or organization login");
    }
    const filter = optionalString(args.filter, "filter", 100);
    const ownerResult = await this.request(
      toolName,
      null,
      `/users/${encodeURIComponent(owner)}`,
      { method: "GET" },
      true,
    );
    const ownerRow = objectRecord(ownerResult.payload);
    const login = optionalOutputString(ownerRow.login, 39) ?? owner;
    const organization = ownerRow.type === "Organization";
    let url: URL;
    if (filter) {
      if (/[:"]/u.test(filter)) throw new GitHubRestInputError("filter must be plain text");
      url = new URL("/search/repositories", GITHUB_REST_API_ORIGIN);
      url.searchParams.set("q", `${filter} in:name ${organization ? "org" : "user"}:${login}`);
    } else if (organization) {
      url = new URL(`/orgs/${encodeURIComponent(login)}/repos`, GITHUB_REST_API_ORIGIN);
      url.searchParams.set("type", "all");
      url.searchParams.set("sort", "full_name");
    } else if (login.toLowerCase() === ownerResult.actor.login.toLowerCase()) {
      // The person's own repositories, private ones included.
      url = new URL("/user/repos", GITHUB_REST_API_ORIGIN);
      url.searchParams.set("affiliation", "owner");
      url.searchParams.set("sort", "full_name");
    } else {
      url = new URL(`/users/${encodeURIComponent(login)}/repos`, GITHUB_REST_API_ORIGIN);
      url.searchParams.set("type", "owner");
      url.searchParams.set("sort", "full_name");
    }
    url.searchParams.set("per_page", limit);
    url.searchParams.set("page", page);
    const result = await this.request(toolName, null, url, { method: "GET" }, true);
    const items = filter ? objectRecord(result.payload).items : result.payload;
    if (!Array.isArray(items))
      throw new GitHubRestProviderError("GitHub returned an invalid list response");
    return resultEnvelope(
      {
        owner: { login, type: organization ? "Organization" : "User" },
        repositories: items.map(projectListedRepository),
        page: Number(page),
        hasMore: items.length === Number(limit),
        ...(filter ? { totalCount: outputInteger(objectRecord(result.payload).total_count) } : {}),
      },
      result,
    );
  }

  private async workflowRunsList(repository: GitHubRestRepository, args: Record<string, unknown>) {
    const workflow = optionalString(args.workflow, "workflow", 256);
    if (workflow !== undefined && !/^(?:\d+|[A-Za-z0-9_.-]+\.ya?ml)$/u.test(workflow)) {
      throw new GitHubRestInputError("workflow must be a workflow file name or numeric id");
    }
    const url = new URL(
      workflow
        ? `/repos/${repository.fullName}/actions/workflows/${encodeURIComponent(workflow)}/runs`
        : `/repos/${repository.fullName}/actions/runs`,
      GITHUB_REST_API_ORIGIN,
    );
    url.searchParams.set(
      "per_page",
      String(optionalPositiveInteger(args.limit, "limit", MAX_PAGE_SIZE) ?? 20),
    );
    url.searchParams.set("page", String(optionalPositiveInteger(args.page, "page", 100) ?? 1));
    const branch = optionalString(args.branch, "branch", 512);
    const event = optionalString(args.event, "event", 64);
    const status = optionalString(args.status, "status", 64);
    let headSha = optionalSha(args.headSha, "headSha");
    const pullNumber = optionalPositiveInteger(
      args.pullNumber,
      "pullNumber",
      Number.MAX_SAFE_INTEGER,
    );
    if (pullNumber !== undefined) {
      const pull = await this.request(
        "workflow_runs_list",
        repository,
        `/repos/${repository.fullName}/pulls/${pullNumber}`,
        { method: "GET" },
        true,
      );
      const sha = optionalOutputString(objectRecord(objectRecord(pull.payload).head).sha, 40);
      if (!sha) throw new GitHubRestProviderError("GitHub returned an invalid pull request");
      if (headSha && headSha !== sha.toLowerCase()) {
        throw new GitHubRestInputError("headSha is not the pull request's head commit");
      }
      headSha = sha.toLowerCase();
    }
    if (branch) url.searchParams.set("branch", branch);
    if (event) url.searchParams.set("event", event);
    if (status) url.searchParams.set("status", status);
    if (headSha) url.searchParams.set("head_sha", headSha);
    const result = await this.request(
      "workflow_runs_list",
      repository,
      url,
      { method: "GET" },
      true,
    );
    const payload = objectRecord(result.payload);
    if (!Array.isArray(payload.workflow_runs))
      throw new GitHubRestProviderError("GitHub returned an invalid list response");
    return resultEnvelope(
      {
        totalCount: outputInteger(payload.total_count),
        runs: payload.workflow_runs.map(projectWorkflowRun),
      },
      result,
    );
  }

  private async workflowRunGet(repository: GitHubRestRepository, args: Record<string, unknown>) {
    const runId = positiveInteger(args.runId, "runId");
    const attempt = optionalPositiveInteger(args.attempt, "attempt", 1_000);
    const run = await this.request(
      "workflow_run_get",
      repository,
      attempt
        ? `/repos/${repository.fullName}/actions/runs/${runId}/attempts/${attempt}`
        : `/repos/${repository.fullName}/actions/runs/${runId}`,
      { method: "GET" },
      true,
    );
    const jobsUrl = new URL(
      attempt
        ? `/repos/${repository.fullName}/actions/runs/${runId}/attempts/${attempt}/jobs`
        : `/repos/${repository.fullName}/actions/runs/${runId}/jobs`,
      GITHUB_REST_API_ORIGIN,
    );
    jobsUrl.searchParams.set("per_page", "100");
    if (!attempt) jobsUrl.searchParams.set("filter", "latest");
    const jobs = await this.request(
      "workflow_run_get",
      repository,
      jobsUrl,
      { method: "GET" },
      true,
    );
    const jobsPayload = objectRecord(jobs.payload);
    const jobList = Array.isArray(jobsPayload.jobs) ? jobsPayload.jobs : [];
    return resultEnvelope(
      {
        run: projectWorkflowRun(run.payload),
        totalJobs: outputInteger(jobsPayload.total_count),
        jobs: jobList.slice(0, 100).map(projectWorkflowJob),
      },
      jobs,
    );
  }

  /**
   * GitHub answers a job log request with a redirect to short-lived signed
   * storage on another host. That URL is fetched without the GitHub
   * credential, and only a bounded window of the log is kept.
   */
  private async workflowJobLogs(repository: GitHubRestRepository, args: Record<string, unknown>) {
    const jobId = positiveInteger(args.jobId, "jobId");
    const offset =
      args.offset === undefined
        ? undefined
        : typeof args.offset === "number" && Number.isSafeInteger(args.offset) && args.offset >= 0
          ? args.offset
          : (() => {
              throw new GitHubRestInputError("offset is invalid");
            })();
    const maxBytes =
      args.maxBytes === undefined
        ? LOG_DEFAULT_BYTES
        : Math.max(1_024, optionalPositiveInteger(args.maxBytes, "maxBytes", LOG_MAX_BYTES)!);
    const url = new URL(
      `/repos/${repository.fullName}/actions/jobs/${jobId}/logs`,
      GITHUB_REST_API_ORIGIN,
    );
    const resolve = async (forceRefresh: boolean) =>
      await this.resolve("workflow_job_logs_get", repository, url, false, forceRefresh);
    const send = async (authority: GitHubRestResolvedAuthority): Promise<Response> => {
      await this.authorize(repository, authority);
      try {
        return await this.fetchImpl(url, {
          method: "GET",
          redirect: "manual",
          headers: {
            accept: "application/vnd.github+json",
            "x-github-api-version": GITHUB_API_VERSION,
            "user-agent": "OpenGeni-GitHub-Bridge/1",
            ...authority.headers,
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        throw new GitHubRestProviderError(`GitHub request failed: ${safeTransportMessage(error)}`);
      }
    };
    let authority = await resolve(false);
    let response = await send(authority);
    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      authority = await resolve(true);
      response = await send(authority);
    }
    const meta = {
      actor: authority.actor,
      requestId: safeHeader(response.headers.get("x-github-request-id"), 128),
      rateLimit: projectRateLimit(response.headers),
    };
    let logResponse = response;
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      const location = response.headers.get("location");
      let target: URL;
      try {
        target = new URL(location ?? "", url);
      } catch {
        throw new GitHubRestProviderError("GitHub returned an invalid log location");
      }
      if (target.protocol !== "https:" || target.username || target.password) {
        throw new GitHubRestProviderError("GitHub returned an invalid log location");
      }
      try {
        // No GitHub credential and no GitHub headers on the storage host;
        // only the byte range wanted.
        logResponse = await this.fetchImpl(target, {
          method: "GET",
          redirect: "follow",
          headers: {
            "user-agent": "OpenGeni-GitHub-Bridge/1",
            range:
              offset === undefined
                ? `bytes=-${maxBytes}`
                : `bytes=${offset}-${offset + maxBytes - 1}`,
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        throw new GitHubRestProviderError(
          `GitHub log download failed: ${safeTransportMessage(error)}`,
        );
      }
    } else if (!response.ok) {
      let payload: unknown = null;
      try {
        payload = await readResponseJsonBounded(response, 64 * 1024, "GitHub REST response");
      } catch {
        payload = null;
      }
      throw new GitHubRestProviderError(providerError(response.status, payload));
    }
    if (logResponse.status === 416) {
      // The offset is past the end of the log.
      await logResponse.body?.cancel().catch(() => undefined);
      const total = contentRangeTotal(logResponse.headers.get("content-range"));
      const at = offset ?? 0;
      return resultEnvelope(
        { jobId, text: "", startByte: at, endByte: at, totalBytes: total, nextOffset: null },
        meta,
      );
    }
    if (logResponse.status === 206 && logResponse.body) {
      const range = parseContentRange(logResponse.headers.get("content-range"));
      if (range) {
        const window = await readRangedLogWindow(logResponse.body, range, {
          tail: offset === undefined,
          maxBytes,
        });
        return resultEnvelope({ jobId, ...window }, meta);
      }
    }
    if (!logResponse.ok || !logResponse.body) {
      await logResponse.body?.cancel().catch(() => undefined);
      throw new GitHubRestProviderError(
        logResponse.status === 410 || logResponse.status === 404
          ? "This job's log is no longer available"
          : `GitHub log download failed (${logResponse.status})`,
      );
    }
    const window = await readLogWindow(logResponse.body, { offset, maxBytes });
    return resultEnvelope({ jobId, ...window }, meta);
  }

  private async get<T>(
    toolName: string,
    repository: GitHubRestRepository,
    path: string,
    project: (payload: unknown) => T,
  ): Promise<unknown> {
    const result = await this.request(toolName, repository, path, { method: "GET" }, true);
    return resultEnvelope(project(result.payload), result);
  }

  private async getList<T>(
    toolName: string,
    repository: GitHubRestRepository,
    path: string,
    args: Record<string, unknown>,
    project: (payload: unknown) => T,
    extra: Record<string, string> = {},
    include: (payload: unknown) => boolean = () => true,
  ): Promise<unknown> {
    const url = new URL(path, GITHUB_REST_API_ORIGIN);
    url.searchParams.set(
      "per_page",
      String(optionalPositiveInteger(args.limit, "limit", MAX_PAGE_SIZE) ?? 30),
    );
    url.searchParams.set("page", String(optionalPositiveInteger(args.page, "page", 100) ?? 1));
    for (const [key, value] of Object.entries(extra)) url.searchParams.set(key, value);
    const result = await this.request(toolName, repository, url, { method: "GET" }, true);
    if (!Array.isArray(result.payload))
      throw new GitHubRestProviderError("GitHub returned an invalid list response");
    return resultEnvelope(result.payload.filter(include).map(project), result);
  }

  private async mutate<T>(
    toolName: string,
    repository: GitHubRestRepository,
    path: string,
    method: "POST" | "PATCH" | "PUT",
    body: Record<string, unknown>,
    project: (payload: unknown) => T,
  ): Promise<unknown> {
    if (repository.access !== "write") {
      throw new GitHubRestInputError("This repository was accepted with read-only authority");
    }
    const result = await this.request(
      toolName,
      repository,
      path,
      {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      false,
    );
    return resultEnvelope(project(result.payload), result);
  }

  private async checksSummary(repository: GitHubRestRepository, args: Record<string, unknown>) {
    const ref = optionalString(args.ref, "ref", 512) ?? repository.defaultRef;
    const commit = `/repos/${repository.fullName}/commits/${encodeURIComponent(ref)}`;
    const checks = await this.checkPages(repository, `${commit}/check-runs`, "check_runs");
    const statuses = await this.checkPages(repository, `${commit}/status`, "statuses");
    const checkRuns = checks.items.map(projectCheckRun);
    const statusItems = statuses.items.map(projectStatus);
    return resultEnvelope(
      {
        ref,
        checkRuns: unsuccessfulFirst(checkRuns, (run) => run.conclusion ?? run.status),
        ...(checkRuns.length > CHECKS_SUMMARY_ITEMS
          ? {
              totalCheckRuns: checks.total,
              ...(checks.items.length < checks.total
                ? { checkRunsCounted: checks.items.length }
                : {}),
              checkRunCounts: countBy(checkRuns, (run) => run.conclusion ?? run.status),
            }
          : {}),
        status: optionalOutputString(objectRecord(statuses.last.payload).state, 64),
        statuses: unsuccessfulFirst(statusItems, (item) => item.state),
        ...(statusItems.length > CHECKS_SUMMARY_ITEMS
          ? {
              totalStatuses: statuses.total,
              ...(statuses.items.length < statuses.total
                ? { statusesCounted: statuses.items.length }
                : {}),
              statusCounts: countBy(statusItems, (item) => item.state),
            }
          : {}),
      },
      statuses.last,
    );
  }

  /** The check runs or statuses of a commit, up to CHECKS_SCAN_PAGES pages of them. */
  private async checkPages(
    repository: GitHubRestRepository,
    path: string,
    field: "check_runs" | "statuses",
  ) {
    const items: unknown[] = [];
    for (let page = 1; ; page += 1) {
      const last = await this.request(
        "checks_summary",
        repository,
        `${path}?per_page=${CHECKS_PAGE_SIZE}&page=${page}`,
        { method: "GET" },
        true,
      );
      const payload = objectRecord(last.payload);
      const rows = Array.isArray(payload[field]) ? payload[field] : [];
      items.push(...rows);
      const total = outputInteger(payload.total_count) ?? items.length;
      if (rows.length === 0 || items.length >= total || page >= CHECKS_SCAN_PAGES) {
        return { items, total, last };
      }
    }
  }

  private async codeSearch(repository: GitHubRestRepository, args: Record<string, unknown>) {
    const query = requiredString(args.query, "query", 512);
    if (/\brepo\s*:/iu.test(query))
      throw new GitHubRestInputError("Do not include a repo qualifier");
    const url = new URL("/search/code", GITHUB_REST_API_ORIGIN);
    url.searchParams.set("q", `${query} repo:${repository.fullName}`);
    url.searchParams.set(
      "per_page",
      String(optionalPositiveInteger(args.limit, "limit", 20) ?? 20),
    );
    url.searchParams.set("page", String(optionalPositiveInteger(args.page, "page", 10) ?? 1));
    const result = await this.request("code_search", repository, url, { method: "GET" }, true);
    const payload = objectRecord(result.payload);
    const items = Array.isArray(payload.items)
      ? payload.items.slice(0, 20).map(projectCodeSearch)
      : [];
    return resultEnvelope({ totalCount: outputInteger(payload.total_count), items }, result);
  }

  private async resolve(
    toolName: string,
    repository: GitHubRestRepository | null,
    url: URL,
    write: boolean,
    forceRefresh: boolean,
  ): Promise<GitHubRestResolvedAuthority> {
    assertGitHubDestination(url);
    if (repository) {
      return await this.options.resolveAuthority({
        serverId: this.options.serverId,
        toolName,
        destinationUrl: url.toString(),
        repository,
        write,
        forceRefresh,
      });
    }
    if (!this.options.account) {
      throw new GitHubRestInputError(`Unsupported GitHub tool: ${toolName}`);
    }
    return await this.options.account.resolveAuthority({
      serverId: this.options.serverId,
      toolName,
      destinationUrl: url.toString(),
      forceRefresh,
    });
  }

  private async authorize(
    repository: GitHubRestRepository | null,
    authority: GitHubRestResolvedAuthority,
  ): Promise<void> {
    assertResolvedAuthority(
      repository ?? {
        connectionId: this.options.account!.connectionId,
        authorityKind: this.options.authorityKind,
      },
      authority,
    );
    if (authority.authorizeProviderRequest && !(await authority.authorizeProviderRequest())) {
      throw new GitHubRestAuthorityError("GitHub repository authority is no longer current");
    }
  }

  private async request(
    toolName: string,
    repository: GitHubRestRepository | null,
    pathInput: string | URL,
    init: RequestInit,
    replaySafe: boolean,
  ): Promise<GitHubProviderResult> {
    const url = new URL(pathInput, GITHUB_REST_API_ORIGIN);
    assertGitHubDestination(url);
    const resolve = async (forceRefresh: boolean) =>
      await this.resolve(toolName, repository, url, !replaySafe, forceRefresh);
    const send = async (authority: GitHubRestResolvedAuthority): Promise<Response> => {
      await this.authorize(repository, authority);
      try {
        return await this.fetchImpl(url, {
          ...init,
          redirect: "error",
          headers: {
            accept: "application/vnd.github+json",
            "x-github-api-version": GITHUB_API_VERSION,
            "user-agent": "OpenGeni-GitHub-Bridge/1",
            ...authority.headers,
            ...headersRecord(init.headers),
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        if (!replaySafe) {
          throw new GitHubRestMutationOutcomeUnknownError(
            "GitHub mutation transport failed after submission; outcome is uncertain",
          );
        }
        throw new GitHubRestProviderError(`GitHub request failed: ${safeTransportMessage(error)}`);
      }
    };
    let authority = await resolve(false);
    let response = await send(authority);
    if (response.status === 401 && replaySafe) {
      await response.body?.cancel().catch(() => undefined);
      authority = await resolve(true);
      response = await send(authority);
    }
    // GitHub answers 4xx when it did not do what was asked, so a refused change
    // is known not to have happened. A 408 can still have been carried out.
    const refused = response.status >= 400 && response.status < 500 && response.status !== 408;
    const retryAfter = response.headers.get("retry-after");
    let payload: unknown;
    try {
      payload = await readResponseJsonBounded(response, RESPONSE_MAX_BYTES, "GitHub REST response");
    } catch (error) {
      if (refused)
        throw new GitHubRestProviderError(providerError(response.status, null, retryAfter));
      if (!replaySafe) {
        throw new GitHubRestMutationOutcomeUnknownError(
          "GitHub mutation returned an unreadable response; outcome is uncertain",
        );
      }
      throw new GitHubRestProviderError(
        `GitHub returned an unreadable response (${response.status}): ${safeErrorMessage(error)}`,
      );
    }
    if (!response.ok) {
      if (!replaySafe && !refused) {
        throw new GitHubRestMutationOutcomeUnknownError(
          `GitHub mutation returned HTTP ${response.status}; outcome is uncertain`,
        );
      }
      throw new GitHubRestProviderError(providerError(response.status, payload, retryAfter));
    }
    return {
      payload,
      actor: authority.actor,
      requestId: safeHeader(response.headers.get("x-github-request-id"), 128),
      rateLimit: projectRateLimit(response.headers),
    };
  }
}
