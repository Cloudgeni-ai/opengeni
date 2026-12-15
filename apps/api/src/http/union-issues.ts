import type * as z from "zod/v4";

type Issue = z.core.$ZodIssue;

function issueKey(issue: Issue): string {
  return JSON.stringify([issue.code, issue.path.map(String), issue.message]);
}

/**
 * A failed union reports only "Invalid input", with each alternative's
 * issues nested inside it. An issue every alternative reports is wrong
 * whatever the caller meant (for example a schedule field on any kind of
 * scheduled-task create), so it replaces the union issue, with its full
 * path. A union whose alternatives disagree stays as it is.
 */
export function withSharedUnionIssues(issues: readonly Issue[]): Issue[] {
  return issues.flatMap((issue) => {
    if (issue.code !== "invalid_union" || issue.errors.length === 0) return [issue];
    const [first, ...others] = issue.errors as Issue[][];
    const shared = first!.filter((candidate) => {
      const key = issueKey(candidate);
      return others.every((branch) => branch.some((other) => issueKey(other) === key));
    });
    if (shared.length === 0) return [issue];
    return withSharedUnionIssues(
      shared.map((candidate) => ({ ...candidate, path: [...issue.path, ...candidate.path] })),
    );
  });
}

/** The first few issues as one plain line, `path: message; …`. */
export function issueSummary(issues: readonly Issue[], limit = 3): string {
  return issues
    .slice(0, limit)
    .map((issue) => {
      const path = issue.path.map(String).join(".");
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
}
