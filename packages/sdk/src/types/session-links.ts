import type { GitFileDiff } from "./sandbox-git";

/**
 * Who a chat waits on. `agent`: the agent said so (`set_waiting_on`);
 * `input`: an open question or approval, which waits on the person the turn
 * works for (`subjectId`). `person` is the name to show when known.
 */
export type SessionWaitingOn = {
  source: "agent" | "input";
  person: string | null;
  subjectId: string | null;
  reason: string | null;
  since: string;
};

export type SessionLinkKind = "pull_request" | "issue" | "thread" | "record" | "link";

export type SessionLinkProvider = "github" | "linear" | "slack" | "opengeni" | "other";

/** Something a chat works on, shown in its Linked panel. */
export type SessionLink = {
  id: string;
  url: string;
  title: string | null;
  kind: SessionLinkKind;
  provider: SessionLinkProvider;
  /** `owner/repo#number` for GitHub, the issue key for Linear, `channel/ts` for Slack. */
  ref: string | null;
  addedBy: "agent" | "person" | "automatic";
  addedAt: string;
};

/** A link's live state as the viewer can read it; null status shows the title only. */
export type SessionLinkLiveStatus = {
  state: "open" | "draft" | "merged" | "closed" | "done" | "unknown";
  label: string | null;
  title: string | null;
  checks: "passing" | "failing" | "pending" | "none" | null;
  review: "approved" | "changes_requested" | "review_required" | "none" | null;
  /** Who a Linear issue is assigned to, by name. */
  assignee?: string | null;
  /** A Slack thread's reply count. */
  replies?: number | null;
  /** When a Slack thread's last reply was posted. */
  lastReplyAt?: string | null;
};

/** The connector a viewer could connect to see a link's live status (Linear, Slack). */
export type SessionLinkConnect = { name: string; capabilityId: string | null };

export type SessionLinkWithStatus = SessionLink & {
  status: SessionLinkLiveStatus | null;
  /** Set when the viewer has no connection that can read this link. */
  connect?: SessionLinkConnect | null;
};

export type SessionLinksResponse = { links: SessionLinkWithStatus[] };

/** A person on a pull request (GitHub login). */
export type SessionPullRequestPerson = { login: string; avatarUrl: string | null };

/**
 * A linked pull request in full, for a chat's PR panel: header facts, its
 * description, changed files as structured hunks, commits, discussion and
 * checks. Lists hold at most one GitHub page (100) each.
 */
export type SessionPullRequestDetail = {
  url: string;
  owner: string;
  repo: string;
  number: number;
  title: string;
  state: "open" | "draft" | "merged" | "closed";
  author: SessionPullRequestPerson | null;
  base: string;
  head: string;
  createdAt: string | null;
  mergedAt: string | null;
  body: string | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  commitCount: number;
  commentCount: number;
  /** GitHub's mergeability; null while GitHub computes it. */
  mergeable: boolean | null;
  checks: SessionLinkLiveStatus["checks"];
  review: SessionLinkLiveStatus["review"];
  files: GitFileDiff[];
  /** More files changed than are listed. */
  filesTruncated: boolean;
  commits: { sha: string; message: string; author: string | null; date: string | null }[];
  comments: {
    id: string;
    kind: "comment" | "review";
    author: SessionPullRequestPerson | null;
    body: string;
    reviewState: "approved" | "changes_requested" | "commented" | null;
    createdAt: string | null;
    url: string | null;
  }[];
  checkRuns: {
    name: string;
    state: "passing" | "failing" | "pending" | "skipped";
    url: string | null;
  }[];
};

/** `pullRequest` is null when the workspace cannot read the pull request. */
export type SessionPullRequestResponse = { pullRequest: SessionPullRequestDetail | null };

export type AddSessionLinkRequest = { url: string; title?: string; kind?: SessionLinkKind };
