import { directTreeManifest } from "../check-source-admission.mjs";
import {
  assertPositiveInteger,
  assertSha,
  assertString,
  assertTimestamp,
  invariant,
  record,
} from "./assertions.mjs";
import { repositoryPath } from "./context.mjs";
import { RELEASE_AUTOMATION_CONTRACT } from "./contract.mjs";
import { paginatedArray, paginatedCheckRuns } from "./github.mjs";
import { assertSourceAncestorOfCurrentMain, directMainRefSha } from "./main-ref.mjs";
import { assertCommit } from "./merge-provenance.mjs";
import { mergedSourceReview, readMergedReleasePull } from "./release-approval.mjs";
import {
  assertReleaseHeadRef,
  assertReleaseHeadRelease,
  releaseHeadTagName,
} from "./release-head-refs.mjs";
import { readRetainedControllerRelease } from "./release-head-seal.mjs";
import { verifyDurableSourceAdmission, verifySuccessfulSourceChecks } from "./source-checks.mjs";
import {
  canonicalReleaseLeafMap,
  classifyReleaseSourceComposition,
  manifestsMatch,
  treeManifestSha256,
} from "./source-composition.mjs";

// ---------------------------------------------------------------------------
// Hotfix release admission.
//
// An urgent app fix lands as a reviewed hotfix/* PR merged into protected
// `production`, not main, and ships before the next Version. The source is the
// exact provider merge result of that PR, retained in current production
// ancestry. It keeps the exact reviewed-head, topology, source-admission and
// push-CI proofs of the ordinary lane, bound to `production` instead of main,
// and additionally requires an approving review of the exact head by someone
// other than its author, unless the dispatcher marks an urgent fix for review
// after merge (recorded as approval: null, reviewAfterMerge: true). A merge commit retains the reviewed head as a parent
// of protected production, so no separate release-head tag is required.
// Version bumps stay on main: the candidate suffixes the chart version, and the
// fix must still be brought to main for the next ordinary release.
// ---------------------------------------------------------------------------

// The repository is public: only reviews from people with write access to it
// (owners, organization members, collaborators) approve or block a hotfix.
const HOTFIX_REVIEWER_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

function hotfixApproval(reviews, pullIdentity, reviewAfterMerge) {
  const latestByReviewer = new Map();
  for (const value of reviews) {
    const review = record(value, "hotfix review");
    if (!["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) continue;
    if (!HOTFIX_REVIEWER_ASSOCIATIONS.has(review.author_association)) continue;
    const reviewer = record(review.user, "hotfix reviewer");
    const reviewerId = assertPositiveInteger(reviewer.id, "hotfix reviewer ID");
    const reviewId = assertPositiveInteger(review.id, "hotfix review ID");
    const previous = latestByReviewer.get(reviewerId);
    if (!previous || previous.id < reviewId) latestByReviewer.set(reviewerId, review);
  }
  const blocking = [...latestByReviewer.values()].filter(
    (review) => review.state === "CHANGES_REQUESTED",
  );
  invariant(blocking.length === 0, "hotfix PR has an outstanding change request");
  const approvals = [...latestByReviewer.values()].filter(
    (review) =>
      review.state === "APPROVED" &&
      review.commit_id === pullIdentity.headSha &&
      review.user.type === "User" &&
      review.user.id !== pullIdentity.author.id,
  );
  if (approvals.length === 0 && reviewAfterMerge) return null;
  invariant(
    approvals.length > 0,
    "hotfix PR has no approving review of its exact head by someone other than its author; " +
      "approve it, or dispatch with review_after_merge=true for an urgent fix reviewed after the fact",
  );
  const approval = approvals.sort((left, right) => left.id - right.id)[0];
  return {
    reviewId: approval.id,
    reviewerLogin: assertString(approval.user.login, "hotfix reviewer login"),
    reviewerId: approval.user.id,
    commitId: approval.commit_id,
    submittedAt: new Date(
      assertTimestamp(approval.submitted_at, "hotfix review time"),
    ).toISOString(),
  };
}

export async function verifyHotfixRelease({ options, logger, context, api }) {
  const production = RELEASE_AUTOMATION_CONTRACT.productionBranch;
  // The reviewed hotfix merge on production; the released source equals it
  // unless the fix is built onto the live release.
  const mergeSha = context.provenanceSha;
  const controllerTag = releaseHeadTagName(context.controllerSha);
  const [initialMain, initialProduction, controllerValue, controllerRef, controllerReleaseValue] =
    await Promise.all([
      api.get(repositoryPath("/git/ref/heads/main")),
      api.get(repositoryPath(`/git/ref/heads/${production}`)),
      api.get(repositoryPath(`/git/commits/${context.controllerSha}`)),
      api.get(repositoryPath(`/git/ref/tags/${controllerTag}`)),
      readRetainedControllerRelease(api, context.controllerSha, true),
    ]);
  // The controller is retained main code; the source is retained production.
  const initialMainSha = directMainRefSha(initialMain, "initial release main");
  await assertSourceAncestorOfCurrentMain(
    api,
    context.controllerSha,
    initialMainSha,
    "initial release main",
    "release controller",
  );
  const initialProductionSha = directMainRefSha(
    initialProduction,
    "initial production",
    production,
  );
  await assertSourceAncestorOfCurrentMain(
    api,
    mergeSha,
    initialProductionSha,
    "initial production",
    "hotfix source",
  );
  const controller = assertCommit(
    controllerValue,
    context.controllerSha,
    "release controller commit",
  );
  assertReleaseHeadRef(controllerRef, context.controllerSha);
  const controllerRelease = assertReleaseHeadRelease(controllerReleaseValue, context.controllerSha);

  const { source, pull, pullNumber, pullIdentity } = await readMergedReleasePull(
    api,
    mergeSha,
    "hotfix source",
    { baseRef: production },
  );
  const headRef = assertString(pull?.head?.ref, "hotfix PR head ref");
  invariant(
    headRef.startsWith(RELEASE_AUTOMATION_CONTRACT.hotfixHeadPrefix) &&
      headRef.length > RELEASE_AUTOMATION_CONTRACT.hotfixHeadPrefix.length,
    "hotfix source PR head is not a hotfix/* branch",
  );
  invariant(
    pull?.head?.repo?.full_name === RELEASE_AUTOMATION_CONTRACT.repository,
    "hotfix source PR head is not in the release repository",
  );
  const [base, head] = await Promise.all([
    api
      .get(repositoryPath(`/git/commits/${pullIdentity.baseSha}`))
      .then((value) => assertCommit(value, pullIdentity.baseSha, "reviewed base commit")),
    api
      .get(repositoryPath(`/git/commits/${pullIdentity.headSha}`))
      .then((value) => assertCommit(value, pullIdentity.headSha, "reviewed head commit")),
  ]);
  const { mergeMethod, sourceComposition } = await classifyReleaseSourceComposition(
    api,
    source,
    base,
    head,
    pullIdentity,
  );
  const reviews = await paginatedArray(
    api,
    repositoryPath(`/pulls/${pullNumber}/reviews`),
    "hotfix PR reviews",
  );
  const approval = hotfixApproval(reviews, pullIdentity, context.reviewAfterMerge);
  const review = mergedSourceReview(pullNumber, mergeSha, pullIdentity);
  const [headChecks, sourceChecks] = await Promise.all([
    paginatedCheckRuns(api, pullIdentity.headSha),
    paginatedCheckRuns(api, mergeSha),
  ]);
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
    RELEASE_AUTOMATION_CONTRACT.checks.hotfixRequiredSource,
    mergeSha,
    production,
  );
  const ontoRelease = context.hotfixOntoRelease
    ? await verifyHotfixOntoReleaseSource(
        api,
        context.sourceSha,
        base,
        head,
        pullIdentity,
        initialProductionSha,
      )
    : null;
  const terminalProductionSha = directMainRefSha(
    await api.get(repositoryPath(`/git/ref/heads/${production}`)),
    "terminal production",
    production,
  );
  await assertSourceAncestorOfCurrentMain(
    api,
    mergeSha,
    terminalProductionSha,
    "terminal production",
    "hotfix source",
  );
  const provenance = {
    version: 2,
    lane: "hotfix",
    repository: RELEASE_AUTOMATION_CONTRACT.repository,
    sourceSha: context.sourceSha,
    sourceTreeSha: ontoRelease ? ontoRelease.source.treeSha : source.treeSha,
    sourceParents: ontoRelease ? ontoRelease.source.parents : source.parents,
    ...(ontoRelease
      ? {
          hotfixOntoRelease: {
            mergeSha,
            mergeTreeSha: source.treeSha,
            releasedSourceSha: ontoRelease.releasedSourceSha,
            releasedSourceTreeSha: ontoRelease.releasedSourceTreeSha,
            patchManifestSha256: ontoRelease.patchManifestSha256,
          },
        }
      : {}),
    controller: {
      sha: context.controllerSha,
      treeSha: controller.treeSha,
      release: controllerRelease,
    },
    pullRequestNumber: pullNumber,
    pullRequestBase: production,
    pullRequestHeadRef: headRef,
    mergeMethod,
    sourceComposition,
    providerPullCommitCount: pullIdentity.commitCount,
    mergedAt: new Date(pullIdentity.mergedAt).toISOString(),
    reviewedBaseSha: pullIdentity.baseSha,
    reviewedBaseTreeSha: base.treeSha,
    reviewedHeadSha: pullIdentity.headSha,
    reviewedHeadTreeSha: head.treeSha,
    review,
    approval,
    reviewAfterMerge: approval === null,
    sourceAdmission,
    requiredSourceChecks,
  };
  logger.log(
    `Verified hotfix PR #${pullNumber} into ${production} (${mergeMethod}), ` +
      (approval
        ? `approved by ${approval.reviewerLogin}`
        : "UNREVIEWED (urgent; review after merge required)") +
      `, with exact checks for ${mergeSha}` +
      (ontoRelease
        ? `; built as exactly its patch onto released ${ontoRelease.releasedSourceSha} (${context.sourceSha}).`
        : "."),
  );
  return provenance;
}

// An urgent hotfix ships the reviewed PR patch on top of the live released
// source, so undeployed production commits don't ship with it. The source must
// be one commit on a candidate-built source in production ancestry whose
// canonical tree change is exactly the reviewed patch.

// Candidate receipts are created only by the release-candidate workflow with
// its GITHUB_TOKEN; a hand-made release must never vouch for a source.
async function assertCandidateReceipt(api, sha) {
  const receipt = await api.getOptional(repositoryPath(`/releases/tags/opengeni-candidate-${sha}`));
  invariant(receipt !== null, `released source ${sha} has no release candidate receipt`);
  const author = RELEASE_AUTOMATION_CONTRACT.versionAuthor;
  invariant(
    receipt?.author?.id === author.id && receipt?.author?.type === author.type,
    `release candidate receipt for ${sha} was not created by the release-candidate workflow`,
  );
}

// The canonical tree change a reviewed PR makes: its merge base to its head.
async function reviewedPatchManifest(api, baseSha, headSha, knownCommits = []) {
  const comparison = await api.get(repositoryPath(`/compare/${baseSha}...${headSha}`));
  invariant(
    comparison?.base_commit?.sha === baseSha && comparison?.commits?.at(-1)?.sha === headSha,
    "reviewed hotfix patch comparison identity changed",
  );
  const patchBaseSha = assertSha(comparison?.merge_base_commit?.sha, "reviewed patch-base SHA");
  const commit = async (sha, label) =>
    knownCommits.find((known) => known.sha === sha) ??
    assertCommit(await api.get(repositoryPath(`/git/commits/${sha}`)), sha, label);
  const [patchBase, head] = await Promise.all([
    commit(patchBaseSha, "reviewed patch-base commit"),
    commit(headSha, "reviewed head commit"),
  ]);
  const [baseTree, headTree] = await Promise.all([
    api.get(repositoryPath(`/git/trees/${patchBase.treeSha}?recursive=1`)),
    api.get(repositoryPath(`/git/trees/${head.treeSha}?recursive=1`)),
  ]);
  const manifest = directTreeManifest(
    canonicalReleaseLeafMap(baseTree, patchBase.treeSha, "reviewed patch-base tree"),
    canonicalReleaseLeafMap(headTree, head.treeSha, "reviewed head tree"),
  );
  invariant(manifest.length > 0, "reviewed hotfix patch is empty");
  return manifest;
}

// The canonical tree change one single-parent build commit makes on its parent.
async function builtPatchManifest(api, source) {
  invariant(
    source.parents.length === 1,
    "a hotfix built onto a release must have exactly one parent",
  );
  const releasedSourceSha = source.parents[0];
  const released = assertCommit(
    await api.get(repositoryPath(`/git/commits/${releasedSourceSha}`)),
    releasedSourceSha,
    "released source commit",
  );
  const [releasedTree, sourceTree] = await Promise.all([
    api.get(repositoryPath(`/git/trees/${released.treeSha}?recursive=1`)),
    api.get(repositoryPath(`/git/trees/${source.treeSha}?recursive=1`)),
  ]);
  return {
    released,
    manifest: directTreeManifest(
      canonicalReleaseLeafMap(releasedTree, released.treeSha, "released source tree"),
      canonicalReleaseLeafMap(sourceTree, source.treeSha, "hotfix-onto-release source tree"),
    ),
  };
}

// An earlier hotfix build is trusted only as the exact reviewed patch of the
// merged hotfix/* PR into production that its Hotfix-PR trailer names.
async function assertHotfixBuildLink(api, link, message, productionSha) {
  const production = RELEASE_AUTOMATION_CONTRACT.productionBranch;
  const match = /^Hotfix-PR: ([1-9][0-9]*)$/m.exec(message);
  invariant(
    link.parents.length === 1 && match !== null,
    `released source ${link.sha} is not in protected production ancestry`,
  );
  const pullNumber = Number(match[1]);
  const pull = await api.get(repositoryPath(`/pulls/${pullNumber}`));
  const headRef = String(pull?.head?.ref ?? "");
  invariant(
    pull?.merged === true &&
      pull?.base?.ref === production &&
      pull?.head?.repo?.full_name === RELEASE_AUTOMATION_CONTRACT.repository &&
      headRef.startsWith(RELEASE_AUTOMATION_CONTRACT.hotfixHeadPrefix) &&
      headRef.length > RELEASE_AUTOMATION_CONTRACT.hotfixHeadPrefix.length,
    `released source ${link.sha} names Hotfix-PR #${pullNumber}, which is not a merged hotfix/* PR into ${production}`,
  );
  const mergeSha = assertSha(pull.merge_commit_sha, `Hotfix-PR #${pullNumber} merge SHA`);
  await assertSourceAncestorOfCurrentMain(
    api,
    mergeSha,
    productionSha,
    "production",
    `Hotfix-PR #${pullNumber} merge`,
  );
  const [reviewed, built] = await Promise.all([
    reviewedPatchManifest(
      api,
      assertSha(pull?.base?.sha, `Hotfix-PR #${pullNumber} base SHA`),
      assertSha(pull?.head?.sha, `Hotfix-PR #${pullNumber} head SHA`),
    ),
    builtPatchManifest(api, link),
  ]);
  invariant(
    manifestsMatch(reviewed, built.manifest),
    `released source ${link.sha} is not exactly the reviewed patch of Hotfix-PR #${pullNumber}`,
  );
}

// A released source is a candidate-built commit in protected production
// ancestry, or an earlier hotfix built the same way onto one (a second hotfix
// on top of a live one). Every link must carry its own workflow-made candidate
// receipt and be exactly its own reviewed patch.
async function assertReleasedSource(api, releasedSourceSha, productionSha) {
  let current = releasedSourceSha;
  for (let depth = 0; depth < 10; depth += 1) {
    await assertCandidateReceipt(api, current);
    if (current === productionSha) return;
    const comparison = await api.get(repositoryPath(`/compare/${current}...${productionSha}`));
    if (
      comparison?.status === "ahead" &&
      comparison?.base_commit?.sha === current &&
      comparison?.merge_base_commit?.sha === current
    ) {
      return;
    }
    const value = await api.get(repositoryPath(`/git/commits/${current}`));
    const link = assertCommit(value, current, "released source commit");
    await assertHotfixBuildLink(api, link, String(value?.message ?? ""), productionSha);
    current = link.parents[0];
  }
  invariant(
    false,
    `released source ${releasedSourceSha} is too many hotfixes away from production`,
  );
}

async function verifyHotfixOntoReleaseSource(
  api,
  sourceSha,
  base,
  head,
  pullIdentity,
  productionSha,
) {
  const source = assertCommit(
    await api.get(repositoryPath(`/git/commits/${sourceSha}`)),
    sourceSha,
    "hotfix-onto-release source commit",
  );
  invariant(
    source.parents.length === 1,
    "a hotfix built onto a release must have exactly one parent",
  );
  const releasedSourceSha = source.parents[0];
  await assertReleasedSource(api, releasedSourceSha, productionSha);
  const [reviewedManifest, built] = await Promise.all([
    reviewedPatchManifest(api, pullIdentity.baseSha, pullIdentity.headSha, [base, head]),
    builtPatchManifest(api, source),
  ]);
  invariant(
    manifestsMatch(reviewedManifest, built.manifest),
    "hotfix source is not exactly the reviewed hotfix patch applied onto the released source",
  );
  return {
    source,
    releasedSourceSha,
    releasedSourceTreeSha: built.released.treeSha,
    patchManifestSha256: treeManifestSha256(reviewedManifest),
  };
}
