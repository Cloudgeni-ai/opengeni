import { invariant } from "./assertions.mjs";
import { repositoryPath } from "./context.mjs";
import { RELEASE_AUTOMATION_CONTRACT } from "./contract.mjs";
import {
  assertVersionProvenancePull,
  verifyFullGreenArtifacts,
  verifyFullGreenStatus,
  verifyTestedDescendantRelease,
} from "./descendant-release.mjs";
import { githubClient, paginatedCheckRuns } from "./github.mjs";
import { verifyHotfixRelease } from "./hotfix-release.mjs";
import {
  assertReleaseMainRef,
  assertSourceAncestorOfCurrentMain,
  directMainRefSha,
} from "./main-ref.mjs";
import { assertCommit } from "./merge-provenance.mjs";
import {
  mergedSourceReview,
  readMergedReleasePull,
  readRetainedReleaseController,
  releaseApprovalContext,
} from "./release-approval.mjs";
import {
  assertReleaseHeadRef,
  assertReleaseHeadRelease,
  releaseHeadTagName,
} from "./release-head-refs.mjs";
import { retainedControllerHint } from "./release-head-seal.mjs";
import { verifyDurableSourceAdmission, verifySuccessfulSourceChecks } from "./source-checks.mjs";
import { classifyReleaseSourceComposition } from "./source-composition.mjs";
import { pendingChangesetEntries, verifyVersionHeadRelease } from "./version-head-release.mjs";

// The candidate job re-checks two source preconditions with git right before
// it builds: a lane=release source is in protected production ancestry and has
// no pending changeset. Admission (verify-approved-merge) checks the same two
// rules through the API so a misordered dispatch fails in seconds, before the
// artifact-runtime build and the public-release environment approval, rather
// than up to an hour later. The candidate job's own checks are unchanged.
// Hotfix admission already proves its merge is in production ancestry, and a
// hotfix may carry changesets.
export async function verifyCandidateSourceReadiness(options = {}) {
  const env = options.env ?? process.env;
  const context = releaseApprovalContext(env, options.sourceSha, options.provenanceSha);
  const api = githubClient(options.fetchImpl ?? globalThis.fetch, context.token);
  return checkCandidateSourceReadiness({ context, api, logger: options.logger ?? console });
}

// versionPull names the admitted exact-source PR when the source is its true
// merge, so a Version PR whose merge also brought in later changesets can be
// released from its own head on the Version-head lane instead.
async function checkCandidateSourceReadiness({ context, api, logger, versionPull = null }) {
  invariant(!context.hotfix, "candidate source readiness applies only to lane=release");
  const production = RELEASE_AUTOMATION_CONTRACT.productionBranch;
  const sourceSha = context.sourceSha;
  const [productionRef, sourceValue] = await Promise.all([
    api.get(repositoryPath(`/git/ref/heads/${production}`)),
    api.get(repositoryPath(`/git/commits/${sourceSha}`)),
  ]);
  const productionSha = directMainRefSha(productionRef, "production", production);
  const source = assertCommit(sourceValue, sourceSha, "release source commit");
  if (sourceSha !== productionSha) {
    // Same rule as `git merge-base --is-ancestor source origin/production`.
    const comparison = await api.get(
      repositoryPath(`/compare/${sourceSha}...${productionSha}?per_page=1`),
    );
    invariant(
      comparison?.status === "ahead" &&
        comparison?.base_commit?.sha === sourceSha &&
        comparison?.merge_base_commit?.sha === sourceSha &&
        comparison?.behind_by === 0,
      `release source ${sourceSha} is not in protected ${production} ancestry yet ` +
        `(${production} is at ${productionSha}), and the candidate build refuses it. ` +
        `Promote it first: merge its main-to-${production} promotion PR with a merge commit, ` +
        "then dispatch the candidate again",
    );
  }
  // `find .changeset -maxdepth 1 -type f`: symbolic links are not files.
  const pending = (await pendingChangesetEntries(api, source, "Candidate")).filter(
    (entry) => entry.mode !== "120000",
  );
  if (pending.length > 0) {
    const paths = pending
      .slice(0, 5)
      .map((entry) => `.changeset/${entry.path}`)
      .join(", ");
    const more = pending.length > 5 ? `, and ${pending.length - 5} more` : "";
    const next = versionPull
      ? `If PR #${versionPull.number} is a Version PR whose merge also brought in changesets ` +
        `merged to main after its Version base, dispatch source_sha=${versionPull.headSha} ` +
        "(its exact head, the Version-head lane) instead; otherwise merge a fresh Version PR " +
        "and release that Version source"
      : "Merge a fresh Version PR and release that Version source";
    invariant(
      false,
      `release source ${sourceSha} still has ${pending.length} pending changeset(s) ` +
        `(${paths}${more}), and the candidate build refuses it. ${next}`,
    );
  }
  logger.log(
    `Release source ${sourceSha} is in protected ${production} ancestry (${productionSha}) ` +
      "and has no pending changesets.",
  );
  return { sourceSha, productionSha, sourceTreeSha: source.treeSha };
}

// What the release-source admission step runs: the exact reviewed provenance,
// then, for lane=release, the candidate build's own source refusals up front.
export async function admitReleaseCandidateSource(options = {}) {
  const env = options.env ?? process.env;
  const context = releaseApprovalContext(env, options.sourceSha, options.provenanceSha);
  const api = githubClient(options.fetchImpl ?? globalThis.fetch, context.token);
  const logger = options.logger ?? console;
  const provenance = await verifyApprovedMergeWith({ options, env, logger, context, api });
  if (context.hotfix) return { provenance, readiness: null };
  const sourceParents = provenance.sourceParents ?? [];
  const versionPull =
    provenance.admissionMode === undefined &&
    sourceParents.length === 2 &&
    sourceParents[1] === provenance.reviewedHeadSha
      ? { number: provenance.pullRequestNumber, headSha: provenance.reviewedHeadSha }
      : null;
  const readiness = await checkCandidateSourceReadiness({ context, api, logger, versionPull });
  return { provenance, readiness };
}

export async function verifyApprovedMerge(options = {}) {
  const env = options.env ?? process.env;
  const logger = options.logger ?? console;
  const context = releaseApprovalContext(env, options.sourceSha, options.provenanceSha);
  const api = githubClient(options.fetchImpl ?? globalThis.fetch, context.token);
  return verifyApprovedMergeWith({ options, env, logger, context, api });
}

async function verifyApprovedMergeWith({ options, env, logger, context, api }) {
  if (context.hotfix) {
    return verifyHotfixRelease({ options, logger, context, api });
  }
  if (context.descendant) {
    return verifyTestedDescendantRelease({ options, env, logger, context, api });
  }
  const { initialMainSha, controller, controllerRelease } = await readRetainedReleaseController(
    api,
    context,
  );
  const merged = await readMergedReleasePull(api, context.sourceSha, "release source", {
    allowVersionHead: true,
  });
  if (merged.versionHead) {
    return verifyVersionHeadRelease({
      options,
      logger,
      context,
      api,
      initialMainSha,
      controller,
      controllerRelease,
      merged,
    });
  }
  const { source, pull, pullNumber, pullIdentity } = merged;
  const controllerIsReviewedBase = context.controllerSha === pullIdentity.baseSha;
  if (!controllerIsReviewedBase) {
    await assertSourceAncestorOfCurrentMain(
      api,
      context.sourceSha,
      context.controllerSha,
      "release controller",
      "admitted source",
      retainedControllerHint(context.controllerSha),
    );
    await assertSourceAncestorOfCurrentMain(
      api,
      context.controllerSha,
      initialMainSha,
      "initial release main",
      "release controller",
    );
  }
  const [base, head] = await Promise.all([
    api
      .get(repositoryPath(`/git/commits/${pullIdentity.baseSha}`))
      .then((value) => assertCommit(value, pullIdentity.baseSha, "reviewed base commit")),
    api
      .get(repositoryPath(`/git/commits/${pullIdentity.headSha}`))
      .then((value) => assertCommit(value, pullIdentity.headSha, "reviewed head commit")),
  ]);
  if (controllerIsReviewedBase) {
    invariant(
      controller.treeSha === base.treeSha,
      "release controller tree differs from the exact reviewed base tree",
    );
  }
  const { mergeMethod, sourceComposition } = await classifyReleaseSourceComposition(
    api,
    source,
    base,
    head,
    pullIdentity,
  );
  // When GitHub's merge-time `pull.base.sha` has advanced past the reviewed
  // patch base, no exact-head Version CI ran against the landed integration
  // base. Admit that shape only for one generated Version commit on its patch
  // base, and only with the landed commit's own fully green push run (below).
  const advancedProviderBase =
    sourceComposition.type === "exact-reviewed-delta-on-moving-main" &&
    sourceComposition.patchBaseSha !== pullIdentity.baseSha;
  if (advancedProviderBase) {
    assertVersionProvenancePull(pull);
    invariant(
      pullIdentity.commitCount === 1 &&
        head.parents.length === 1 &&
        head.parents[0] === sourceComposition.patchBaseSha,
      "advanced-provider-base release head is not one generated commit on its patch base",
    );
  }
  const review = mergedSourceReview(pullNumber, context.sourceSha, pullIdentity);

  const releaseHeadTag = releaseHeadTagName(pullIdentity.headSha);
  const [headChecks, sourceChecks, releaseHeadRef, releaseHeadReleaseValue] = await Promise.all([
    paginatedCheckRuns(api, pullIdentity.headSha),
    paginatedCheckRuns(api, context.sourceSha),
    api.get(repositoryPath(`/git/ref/tags/${releaseHeadTag}`)),
    api.get(repositoryPath(`/releases/tags/${releaseHeadTag}`)),
  ]);
  assertReleaseHeadRef(releaseHeadRef, pullIdentity.headSha);
  const releaseHeadRelease = assertReleaseHeadRelease(
    releaseHeadReleaseValue,
    pullIdentity.headSha,
  );
  const sourceAdmission = await verifyDurableSourceAdmission({
    api,
    checks: headChecks,
    pull,
    pullNumber,
    baseSha: pullIdentity.baseSha,
    headSha: pullIdentity.headSha,
    token: context.token,
    fetchImpl: options.fetchImpl ?? globalThis.fetch,
    logger,
  });
  const requiredSourceChecks = await verifySuccessfulSourceChecks(
    api,
    sourceChecks,
    advancedProviderBase
      ? [
          ...RELEASE_AUTOMATION_CONTRACT.checks.requiredSource,
          ...RELEASE_AUTOMATION_CONTRACT.checks.fullGreenJobs,
        ]
      : RELEASE_AUTOMATION_CONTRACT.checks.requiredSource,
    context.sourceSha,
  );
  let fullGreen;
  if (advancedProviderBase) {
    const { workflowRunId, workflowRunAttempt } = requiredSourceChecks[0];
    fullGreen = {
      workflowRunId,
      workflowRunAttempt,
      status: await verifyFullGreenStatus(
        api,
        context.sourceSha,
        workflowRunId,
        workflowRunAttempt,
      ),
      artifacts: await verifyFullGreenArtifacts(
        api,
        context.sourceSha,
        workflowRunId,
        workflowRunAttempt,
      ),
    };
  }
  const terminalMain = await api.get(repositoryPath("/git/ref/heads/main"));
  const terminalMainSha = await assertReleaseMainRef(
    api,
    terminalMain,
    context.sourceSha,
    "terminal release main",
  );
  if (!controllerIsReviewedBase) {
    await assertSourceAncestorOfCurrentMain(
      api,
      context.controllerSha,
      terminalMainSha,
      "terminal release main",
      "release controller",
    );
  }

  const provenance = {
    version: 2,
    repository: RELEASE_AUTOMATION_CONTRACT.repository,
    sourceSha: context.sourceSha,
    sourceTreeSha: source.treeSha,
    sourceParents: source.parents,
    controller: {
      sha: context.controllerSha,
      treeSha: controller.treeSha,
      release: controllerRelease,
    },
    pullRequestNumber: pullNumber,
    mergeMethod,
    sourceComposition,
    providerPullCommitCount: pullIdentity.commitCount,
    mergedAt: new Date(pullIdentity.mergedAt).toISOString(),
    reviewedBaseSha: pullIdentity.baseSha,
    reviewedBaseTreeSha: base.treeSha,
    reviewedHeadSha: pullIdentity.headSha,
    reviewedHeadTreeSha: head.treeSha,
    releaseHead: {
      name: releaseHeadTag,
      ref: `refs/tags/${releaseHeadTag}`,
      sha: pullIdentity.headSha,
    },
    releaseHeadRelease,
    review,
    sourceAdmission,
    requiredSourceChecks,
    ...(fullGreen ? { fullGreen } : {}),
  };
  logger.log(
    `Verified PR #${pullNumber} ${mergeMethod} provenance and exact checks for ${context.sourceSha}.`,
  );
  return provenance;
}
