import {
  assertPositiveInteger,
  assertSha,
  canonicalSha256,
  invariant,
  record,
  requiredEnvironment,
} from "./assertions.mjs";
import { repositoryPath } from "./context.mjs";
import { RELEASE_AUTOMATION_CONTRACT } from "./contract.mjs";
import { paginatedArray } from "./github.mjs";
import { assertReleaseMainRef } from "./main-ref.mjs";
import { assertCommit, assertMergedPull, assertProviderMergeEvent } from "./merge-provenance.mjs";
import {
  assertReleaseHeadRef,
  assertReleaseHeadRelease,
  releaseHeadTagName,
} from "./release-head-refs.mjs";
import { readRetainedControllerRelease, retainedControllerHint } from "./release-head-seal.mjs";

export function releaseApprovalContext(env, suppliedSourceSha, suppliedProvenanceSha) {
  requiredEnvironment(env, [
    "GITHUB_API_URL",
    "GITHUB_EVENT_NAME",
    "GITHUB_REF",
    "GITHUB_REPOSITORY",
    "GITHUB_SERVER_URL",
    "GITHUB_SHA",
    "GITHUB_TOKEN",
    "GITHUB_WORKFLOW_SHA",
    "RELEASE_CONTROLLER_SHA",
  ]);
  invariant(
    env.GITHUB_API_URL === RELEASE_AUTOMATION_CONTRACT.apiUrl,
    "unexpected GitHub API origin",
  );
  invariant(
    env.GITHUB_SERVER_URL === RELEASE_AUTOMATION_CONTRACT.serverUrl,
    "unexpected GitHub server origin",
  );
  invariant(
    env.GITHUB_REPOSITORY === RELEASE_AUTOMATION_CONTRACT.repository,
    "unexpected repository",
  );
  invariant(env.GITHUB_EVENT_NAME === "workflow_dispatch", "unexpected workflow event");
  const sourceSha = assertSha(suppliedSourceSha ?? env.SOURCE_SHA, "release source SHA");
  const controllerSha = assertSha(env.RELEASE_CONTROLLER_SHA, "release controller SHA");
  const dispatchedFrom = `; this run is ${env.GITHUB_REF} at ${env.GITHUB_SHA}`;
  const controllerHint = retainedControllerHint(controllerSha, env.RELEASE_LANE === "hotfix");
  invariant(
    assertSha(env.GITHUB_SHA, "GITHUB_SHA") === controllerSha,
    `dispatch ref differs from release controller SHA${dispatchedFrom}${controllerHint}`,
  );
  invariant(
    assertSha(env.GITHUB_WORKFLOW_SHA, "GITHUB_WORKFLOW_SHA") === controllerSha,
    `workflow definition differs from release controller SHA${dispatchedFrom}${controllerHint}`,
  );
  invariant(
    env.GITHUB_REF === `refs/tags/${releaseHeadTagName(controllerSha)}`,
    `release workflow is not running from the retained controller ref${dispatchedFrom}${controllerHint}`,
  );
  invariant(controllerSha !== sourceSha, "release controller must differ from release source");
  // The Version provenance SHA is explicit and separate from the released
  // candidate SHA. Omitted or equal means the established exact-source lane.
  const suppliedProvenance = suppliedProvenanceSha ?? env.RELEASE_PROVENANCE_SHA ?? "";
  invariant(typeof suppliedProvenance === "string", "Version provenance SHA is invalid");
  const provenanceSha =
    suppliedProvenance === "" ? sourceSha : assertSha(suppliedProvenance, "Version provenance SHA");
  invariant(
    controllerSha !== provenanceSha,
    "release controller must differ from the Version provenance",
  );
  const lane = env.RELEASE_LANE ?? "";
  invariant(lane === "" || lane === "release" || lane === "hotfix", "release lane is invalid");
  const hotfix = lane === "hotfix";
  // A hotfix's provenance_sha, when it differs from source_sha, is the merge of
  // its reviewed hotfix/* PR into production: source_sha is then that PR's
  // patch built onto the live released source (verifyHotfixOntoReleaseSource).
  const hotfixOntoRelease = hotfix && provenanceSha !== sourceSha;
  const reviewAfterMergeValue = env.RELEASE_REVIEW_AFTER_MERGE ?? "";
  invariant(
    ["", "false", "true"].includes(reviewAfterMergeValue),
    "review_after_merge must be true or false",
  );
  const reviewAfterMerge = reviewAfterMergeValue === "true";
  invariant(!reviewAfterMerge || hotfix, "review_after_merge is only valid for a hotfix");
  return {
    controllerSha,
    sourceSha,
    provenanceSha,
    descendant: !hotfix && provenanceSha !== sourceSha,
    hotfix,
    hotfixOntoRelease,
    reviewAfterMerge,
    token: env.GITHUB_TOKEN,
  };
}

export async function readRetainedReleaseController(api, context) {
  const controllerTag = releaseHeadTagName(context.controllerSha);
  const [initialMain, controllerValue, controllerRef, controllerReleaseValue] = await Promise.all([
    api.get(repositoryPath("/git/ref/heads/main")),
    api.get(repositoryPath(`/git/commits/${context.controllerSha}`)),
    api.get(repositoryPath(`/git/ref/tags/${controllerTag}`)),
    readRetainedControllerRelease(api, context.controllerSha),
  ]);
  // The released source (the exact source or the tested descendant tip) must be
  // retained on protected main before any provenance is trusted.
  const initialMainSha = await assertReleaseMainRef(
    api,
    initialMain,
    context.sourceSha,
    "initial release main",
  );
  const controller = assertCommit(
    controllerValue,
    context.controllerSha,
    "release controller commit",
  );
  assertReleaseHeadRef(controllerRef, context.controllerSha);
  const controllerRelease = assertReleaseHeadRelease(controllerReleaseValue, context.controllerSha);
  return { initialMainSha, controller, controllerRelease };
}

// Binds one provider merge result to exactly one merged pull request, its
// detail projection and its single provider merge event.
// With allowVersionHead, a source that is the head (not the merge result) of
// its only associated pull request is returned unverified for the separate
// Version-head lane, which proves that shape strictly.
export async function readMergedReleasePull(api, mergeSha, label = "release source", options = {}) {
  const source = assertCommit(
    await api.get(repositoryPath(`/git/commits/${mergeSha}`)),
    mergeSha,
    `${label} commit`,
  );

  const pulls = await paginatedArray(
    api,
    repositoryPath(`/commits/${mergeSha}/pulls`),
    "associated pull requests",
  );
  invariant(pulls.length === 1, `${label} is not associated with exactly one pull request`);
  const associatedPull = record(pulls[0], "associated pull request");
  const pullNumber = assertPositiveInteger(associatedPull.number, "associated pull-request number");
  if (
    options.allowVersionHead === true &&
    associatedPull.merge_commit_sha !== mergeSha &&
    associatedPull.head?.sha === mergeSha
  ) {
    return { versionHead: true, source, associatedPull, pullNumber };
  }
  invariant(
    associatedPull.merge_commit_sha === mergeSha,
    "associated pull summary merge SHA changed",
  );
  const pull = record(await api.get(repositoryPath(`/pulls/${pullNumber}`)), "pull-request detail");
  const pullIdentity = assertMergedPull(pull, {
    pullNumber,
    sourceSha: mergeSha,
    baseRef: options.baseRef,
  });
  invariant(
    associatedPull.base?.sha === pullIdentity.baseSha &&
      associatedPull.head?.sha === pullIdentity.headSha,
    "associated pull summary differs from pull-request detail",
  );
  const timeline = await paginatedArray(
    api,
    repositoryPath(`/issues/${pullNumber}/timeline`),
    "pull-request timeline",
  );
  assertProviderMergeEvent(timeline, mergeSha, pullIdentity);
  return { source, pull, pullNumber, pullIdentity };
}

export function mergedSourceReview(pullNumber, sourceSha, pullIdentity) {
  const reviewUrl =
    `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}` +
    `/pull/${pullNumber}`;
  return {
    type: "merged-source",
    id: pullNumber,
    url: reviewUrl,
    evidenceSha256: canonicalSha256({
      version: 1,
      kind: "merged-source",
      repository: RELEASE_AUTOMATION_CONTRACT.repository,
      pullRequestNumber: pullNumber,
      sourceSha,
      reviewedBaseSha: pullIdentity.baseSha,
      reviewedHeadSha: pullIdentity.headSha,
    }),
  };
}
