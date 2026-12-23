import type { GitHubRestRepository, GitHubRestResolvedAuthority } from "./authority";
import { MAX_TEXT } from "./constants";
import { optionalOutputString, outputInteger } from "./responses";
import { recordOrEmpty } from "@opengeni/contracts/values";

export function projectAcceptedRepository(
  repository: GitHubRestRepository,
  actor: GitHubRestResolvedAuthority["actor"],
) {
  return {
    repositoryId: repository.repositoryId,
    fullName: repository.fullName,
    canonicalUrl: repository.canonicalUrl,
    defaultRef: repository.defaultRef,
    access: repository.access,
    attribution: actor,
  };
}

function projectUser(value: unknown) {
  const row = recordOrEmpty(value);
  return {
    id: outputInteger(row.id),
    login: optionalOutputString(row.login, 128),
    type: optionalOutputString(row.type, 64),
  };
}

export function projectRepository(value: unknown) {
  const row = recordOrEmpty(value);
  return {
    id: outputInteger(row.id),
    fullName: optionalOutputString(row.full_name, 256),
    private: row.private === true,
    archived: row.archived === true,
    defaultBranch: optionalOutputString(row.default_branch, 512),
    htmlUrl: optionalOutputString(row.html_url, 1_024),
    permissions: projectPermissions(row.permissions),
    owner: projectUser(row.owner),
  };
}

function projectPermissions(value: unknown) {
  const row = recordOrEmpty(value);
  return {
    pull: row.pull === true,
    triage: row.triage === true,
    push: row.push === true,
    maintain: row.maintain === true,
    admin: row.admin === true,
  };
}

export function projectBranch(value: unknown) {
  const row = recordOrEmpty(value);
  const commit = recordOrEmpty(row.commit);
  return {
    name: optionalOutputString(row.name, 512),
    protected: row.protected === true,
    commitSha: optionalOutputString(commit.sha, 40),
  };
}

export function projectRef(value: unknown) {
  const row = recordOrEmpty(value);
  const object = recordOrEmpty(row.object);
  return {
    ref: optionalOutputString(row.ref, 512),
    nodeId: optionalOutputString(row.node_id, 256),
    object: {
      type: optionalOutputString(object.type, 64),
      sha: optionalOutputString(object.sha, 40),
      url: optionalOutputString(object.url, 1_024),
    },
  };
}

export function projectContent(value: unknown): unknown {
  if (Array.isArray(value)) return value.slice(0, 1_000).map(projectContent);
  const row = recordOrEmpty(value);
  return {
    type: optionalOutputString(row.type, 64),
    name: optionalOutputString(row.name, 512),
    path: optionalOutputString(row.path, 4_096),
    sha: optionalOutputString(row.sha, 40),
    size: outputInteger(row.size),
    encoding: optionalOutputString(row.encoding, 64),
    content: optionalOutputString(row.content, 768 * 1024),
    downloadUrl: null,
    htmlUrl: optionalOutputString(row.html_url, 1_024),
  };
}

export function projectIssue(value: unknown) {
  const row = recordOrEmpty(value);
  return {
    id: outputInteger(row.id),
    number: outputInteger(row.number),
    title: optionalOutputString(row.title, 512),
    body: optionalOutputString(row.body, MAX_TEXT),
    state: optionalOutputString(row.state, 64),
    locked: row.locked === true,
    author: projectUser(row.user),
    assignees: Array.isArray(row.assignees) ? row.assignees.slice(0, 50).map(projectUser) : [],
    labels: Array.isArray(row.labels)
      ? row.labels
          .slice(0, 50)
          .map((label) =>
            typeof label === "string"
              ? label.slice(0, 128)
              : optionalOutputString(recordOrEmpty(label).name, 128),
          )
      : [],
    comments: outputInteger(row.comments),
    createdAt: optionalOutputString(row.created_at, 64),
    updatedAt: optionalOutputString(row.updated_at, 64),
    htmlUrl: optionalOutputString(row.html_url, 1_024),
  };
}

export function projectPullRequest(value: unknown) {
  const row = recordOrEmpty(value);
  const head = recordOrEmpty(row.head);
  const base = recordOrEmpty(row.base);
  const mergedAt = optionalOutputString(row.merged_at, 64);
  return {
    id: outputInteger(row.id),
    number: outputInteger(row.number),
    title: optionalOutputString(row.title, 512),
    body: optionalOutputString(row.body, MAX_TEXT),
    state: optionalOutputString(row.state, 64),
    draft: row.draft === true,
    // GitHub's pull request list omits `merged`; `merged_at` is set on both.
    merged: row.merged === true || mergedAt !== null,
    mergeable: typeof row.mergeable === "boolean" ? row.mergeable : null,
    author: projectUser(row.user),
    head: {
      ref: optionalOutputString(head.ref, 512),
      sha: optionalOutputString(head.sha, 40),
    },
    base: {
      ref: optionalOutputString(base.ref, 512),
      sha: optionalOutputString(base.sha, 40),
    },
    requestedReviewers: Array.isArray(row.requested_reviewers)
      ? row.requested_reviewers.slice(0, 50).map(projectUser)
      : [],
    createdAt: optionalOutputString(row.created_at, 64),
    updatedAt: optionalOutputString(row.updated_at, 64),
    closedAt: optionalOutputString(row.closed_at, 64),
    mergedAt,
    htmlUrl: optionalOutputString(row.html_url, 1_024),
  };
}

export function projectComment(value: unknown) {
  const row = recordOrEmpty(value);
  return {
    id: outputInteger(row.id),
    body: optionalOutputString(row.body, MAX_TEXT),
    author: projectUser(row.user),
    createdAt: optionalOutputString(row.created_at, 64),
    updatedAt: optionalOutputString(row.updated_at, 64),
    htmlUrl: optionalOutputString(row.html_url, 1_024),
  };
}

export function projectReviewRequest(value: unknown) {
  const row = recordOrEmpty(value);
  return {
    requestedReviewers: Array.isArray(row.requested_reviewers)
      ? row.requested_reviewers.slice(0, 50).map(projectUser)
      : [],
    requestedTeams: Array.isArray(row.requested_teams)
      ? row.requested_teams.slice(0, 50).map((team) => ({
          id: outputInteger(recordOrEmpty(team).id),
          slug: optionalOutputString(recordOrEmpty(team).slug, 128),
        }))
      : [],
  };
}

export function projectReview(value: unknown) {
  const row = recordOrEmpty(value);
  return {
    id: outputInteger(row.id),
    state: optionalOutputString(row.state, 64),
    body: optionalOutputString(row.body, MAX_TEXT),
    commitId: optionalOutputString(row.commit_id, 40),
    author: projectUser(row.user),
    submittedAt: optionalOutputString(row.submitted_at, 64),
    htmlUrl: optionalOutputString(row.html_url, 1_024),
  };
}

export function projectMerge(value: unknown) {
  const row = recordOrEmpty(value);
  return {
    sha: optionalOutputString(row.sha, 40),
    merged: row.merged === true,
    message: optionalOutputString(row.message, 512),
  };
}

export function projectCheckRun(value: unknown) {
  const row = recordOrEmpty(value);
  const app = recordOrEmpty(row.app);
  return {
    id: outputInteger(row.id),
    name: optionalOutputString(row.name, 256),
    status: optionalOutputString(row.status, 64),
    conclusion: optionalOutputString(row.conclusion, 64),
    startedAt: optionalOutputString(row.started_at, 64),
    completedAt: optionalOutputString(row.completed_at, 64),
    app: {
      id: outputInteger(app.id),
      slug: optionalOutputString(app.slug, 128),
    },
    htmlUrl: optionalOutputString(row.html_url, 1_024),
  };
}

export function projectStatus(value: unknown) {
  const row = recordOrEmpty(value);
  return {
    id: outputInteger(row.id),
    state: optionalOutputString(row.state, 64),
    context: optionalOutputString(row.context, 256),
    description: optionalOutputString(row.description, 512),
    targetUrl: optionalOutputString(row.target_url, 1_024),
    creator: projectUser(row.creator),
    createdAt: optionalOutputString(row.created_at, 64),
  };
}

export function projectCodeSearch(value: unknown) {
  const row = recordOrEmpty(value);
  const repository = recordOrEmpty(row.repository);
  return {
    name: optionalOutputString(row.name, 512),
    path: optionalOutputString(row.path, 4_096),
    sha: optionalOutputString(row.sha, 40),
    htmlUrl: optionalOutputString(row.html_url, 1_024),
    repository: {
      id: outputInteger(repository.id),
      fullName: optionalOutputString(repository.full_name, 256),
    },
  };
}

export function projectListedRepository(value: unknown) {
  const row = recordOrEmpty(value);
  return {
    ...projectRepository(value),
    description: optionalOutputString(row.description, 512),
    visibility: optionalOutputString(row.visibility, 32),
    pushedAt: optionalOutputString(row.pushed_at, 64),
  };
}

export function projectWorkflowRun(value: unknown) {
  const row = recordOrEmpty(value);
  const pullRequests = Array.isArray(row.pull_requests) ? row.pull_requests : [];
  return {
    id: outputInteger(row.id),
    name: optionalOutputString(row.name, 256),
    displayTitle: optionalOutputString(row.display_title, 512),
    workflowId: outputInteger(row.workflow_id),
    path: optionalOutputString(row.path, 512),
    event: optionalOutputString(row.event, 64),
    status: optionalOutputString(row.status, 64),
    conclusion: optionalOutputString(row.conclusion, 64),
    headBranch: optionalOutputString(row.head_branch, 512),
    headSha: optionalOutputString(row.head_sha, 40),
    // The date written into the head commit, which its author can set freely;
    // createdAt and runStartedAt are GitHub's own times for the run.
    headCommitAt: optionalOutputString(recordOrEmpty(row.head_commit).timestamp, 64),
    runNumber: outputInteger(row.run_number),
    runAttempt: outputInteger(row.run_attempt),
    createdAt: optionalOutputString(row.created_at, 64),
    updatedAt: optionalOutputString(row.updated_at, 64),
    runStartedAt: optionalOutputString(row.run_started_at, 64),
    htmlUrl: optionalOutputString(row.html_url, 1_024),
    actor: projectUser(row.actor),
    pullRequests: pullRequests
      .slice(0, 20)
      .map((entry) => outputInteger(recordOrEmpty(entry).number))
      .filter((entry): entry is number => entry !== null),
  };
}

export function projectWorkflowJob(value: unknown) {
  const row = recordOrEmpty(value);
  const steps = Array.isArray(row.steps) ? row.steps : [];
  return {
    id: outputInteger(row.id),
    name: optionalOutputString(row.name, 256),
    status: optionalOutputString(row.status, 64),
    conclusion: optionalOutputString(row.conclusion, 64),
    startedAt: optionalOutputString(row.started_at, 64),
    completedAt: optionalOutputString(row.completed_at, 64),
    runAttempt: outputInteger(row.run_attempt),
    runnerName: optionalOutputString(row.runner_name, 256),
    htmlUrl: optionalOutputString(row.html_url, 1_024),
    steps: steps.slice(0, 200).map((step) => {
      const entry = recordOrEmpty(step);
      return {
        number: outputInteger(entry.number),
        name: optionalOutputString(entry.name, 256),
        status: optionalOutputString(entry.status, 64),
        conclusion: optionalOutputString(entry.conclusion, 64),
      };
    }),
  };
}
