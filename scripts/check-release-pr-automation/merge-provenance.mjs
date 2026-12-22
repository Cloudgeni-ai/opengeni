import {
  assertPositiveInteger,
  assertSha,
  assertString,
  assertTimestamp,
  invariant,
  record,
} from "./assertions.mjs";
import { repositoryApiUrl } from "./context.mjs";
import { RELEASE_AUTOMATION_CONTRACT } from "./contract.mjs";
import { assertIdentity } from "./github.mjs";

export function assertCommit(value, expectedSha, label) {
  invariant(value?.sha === expectedSha, `${label} identity changed`);
  const treeSha = assertSha(value?.tree?.sha, `${label} tree SHA`);
  invariant(Array.isArray(value?.parents), `${label} parents are missing`);
  const parents = value.parents.map((parent, index) =>
    assertSha(parent?.sha, `${label} parent ${index}`),
  );
  return { sha: expectedSha, treeSha, parents };
}

export function assertMergedPull(value, expected) {
  invariant(value?.number === expected.pullNumber, "associated pull-request number changed");
  invariant(
    value?.state === "closed" && value?.merged === true,
    "associated pull request is not merged",
  );
  invariant(value?.merge_commit_sha === expected.sourceSha, "pull-request merge SHA changed");
  invariant(
    value?.html_url ===
      `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}/pull/${expected.pullNumber}`,
    "pull-request URL changed",
  );
  invariant(
    value?.base?.ref === (expected.baseRef ?? RELEASE_AUTOMATION_CONTRACT.defaultBranch),
    "pull-request base changed",
  );
  invariant(
    value?.base?.repo?.full_name === RELEASE_AUTOMATION_CONTRACT.repository,
    "pull-request base repository changed",
  );
  const baseSha = assertSha(value?.base?.sha, "pull-request base SHA");
  const headSha = assertSha(value?.head?.sha, "pull-request head SHA");
  invariant(baseSha !== headSha, "pull-request base and head are identical");
  invariant(
    Number.isSafeInteger(value?.commits) && value.commits > 0 && value.commits <= 250,
    "pull-request commit count is invalid",
  );
  invariant(
    Array.isArray(value?.requested_reviewers),
    "pull-request requested reviewers are missing",
  );
  const mergedAt = assertTimestamp(value?.merged_at, "pull-request merge timestamp");
  const author = record(value?.user, "pull-request author");
  assertString(author.login, "pull-request author login");
  assertPositiveInteger(author.id, "pull-request author ID");
  invariant(author.type === "User" || author.type === "Bot", "pull-request author type is invalid");
  const merger = record(value?.merged_by, "pull-request merge actor");
  assertString(merger.login, "pull-request merge actor login");
  assertPositiveInteger(merger.id, "pull-request merge actor ID");
  invariant(
    merger.type === "User" || merger.type === "Bot",
    "pull-request merge actor type is invalid",
  );
  return {
    baseSha,
    headSha,
    mergedAt,
    author,
    merger,
    commitCount: value.commits,
  };
}

export function assertProviderMergeEvent(events, sourceSha, pullIdentity) {
  const matching = events.filter(
    (event) => event?.event === "merged" && event?.commit_id === sourceSha,
  );
  invariant(
    matching.length === 1,
    "release source is not represented by exactly one provider merge event",
  );
  const event = record(matching[0], "provider merge event");
  invariant(
    event.commit_url === repositoryApiUrl(`/commits/${sourceSha}`),
    "provider merge event commit URL changed",
  );
  // GitHub can record the timeline event a second after pull.merged_at.
  // Bind identity to the exact commit and actor, not independently recorded clocks.
  assertTimestamp(event.created_at, "provider merge event timestamp");
  assertIdentity(event.actor, pullIdentity.merger, "provider merge actor");
  assertString(event.node_id, "provider merge event node ID");
  const eventId = assertPositiveInteger(event.id, "provider merge event ID");
  invariant(
    event.url === repositoryApiUrl(`/issues/events/${eventId}`),
    "provider merge event URL changed",
  );
}

export function validateLinearCompare(value, baseSha, sourceSha, expectedCommitCount) {
  invariant(
    value?.status === "ahead",
    "rewritten release source is not strictly ahead of its PR base",
  );
  invariant(value?.base_commit?.sha === baseSha, "compare response base commit changed");
  invariant(value?.merge_base_commit?.sha === baseSha, "compare response merge base changed");
  invariant(value?.behind_by === 0, "rewritten release source is behind its PR base");
  invariant(
    value?.ahead_by === expectedCommitCount && value?.total_commits === expectedCommitCount,
    "rewritten release source commit count differs from provider PR evidence",
  );
  invariant(
    Array.isArray(value?.commits) && value.commits.length === expectedCommitCount,
    "compare response does not contain the complete rewritten commit range",
  );
  let parent = baseSha;
  for (const [index, commit] of value.commits.entries()) {
    invariant(
      Array.isArray(commit?.parents) && commit.parents.length === 1,
      "rewritten release range is not linear",
    );
    invariant(commit.parents[0]?.sha === parent, "rewritten release range has a discontinuity");
    parent = assertSha(commit?.sha, `rewritten release commit ${index}`);
  }
  invariant(parent === sourceSha, "rewritten release range does not terminate at the source SHA");
}
