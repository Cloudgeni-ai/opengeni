import {
  verifyHistoricalSourceAdmission,
  verifySourceAdmission,
} from "../check-source-admission.mjs";
import {
  assertPositiveInteger,
  assertSha,
  assertString,
  invariant,
  requiredEnvironment,
} from "./assertions.mjs";
import { baseGithubContext, repositoryPath } from "./context.mjs";
import { RELEASE_AUTOMATION_CONTRACT } from "./contract.mjs";
import {
  assertIdentity,
  assertRepository,
  githubClient,
  paginatedArray,
  paginatedCheckRuns,
} from "./github.mjs";
import { assertMainRef, assertSourceAncestorOfCurrentMain, directMainRefSha } from "./main-ref.mjs";
import { assertCommit, assertMergedPull, assertProviderMergeEvent } from "./merge-provenance.mjs";
import {
  assertReleaseHeadRef,
  assertReleaseHeadRelease,
  createReleaseHeadRef,
  createReleaseHeadRelease,
  ensureReleaseHeadRef,
  ensureReleaseHeadRelease,
  releaseHeadTagName,
} from "./release-head-refs.mjs";
import { assertSuccessfulCheck, assertSuccessfulCheckRun } from "./source-checks.mjs";
import { classifyMergeOutcome } from "./source-composition.mjs";
import { checkIdentity, findCheckRun, upsertCheckRun } from "./version-pr-checks.mjs";
import { syntheticSourceAdmissionContext } from "./version-pr-dispatch.mjs";

function releaseHeadSealInputs(env, suppliedInputs) {
  const values = suppliedInputs ?? {
    prNumber: env.RELEASE_HEAD_PR_NUMBER,
    baseSha: env.RELEASE_HEAD_BASE_SHA,
    headSha: env.RELEASE_HEAD_SHA,
  };
  const inputs = {
    prNumber: assertPositiveInteger(values.prNumber, "release-head PR number"),
    baseSha: assertSha(values.baseSha, "release-head base SHA"),
    headSha: assertSha(values.headSha, "release-head SHA"),
  };
  invariant(inputs.headSha !== inputs.baseSha, "release head SHA equals its base SHA");
  return inputs;
}

function releaseHeadSealContext(env, suppliedInputs) {
  const github = baseGithubContext(
    env,
    RELEASE_AUTOMATION_CONTRACT.sealWorkflowPath,
    "workflow_dispatch",
  );
  requiredEnvironment(env, ["GITHUB_RUN_ID"]);
  const inputs = releaseHeadSealInputs(env, suppliedInputs);
  invariant(github.sha === inputs.baseSha, "release-head workflow SHA differs from its base SHA");
  return {
    ...github,
    ...inputs,
    workflowRunId: assertPositiveInteger(env.GITHUB_RUN_ID, "seal workflow run ID"),
  };
}

function assertOpenReleasePull(pull, context, expectedBaseSha) {
  invariant(pull?.number === context.prNumber, "release-head pull-request number changed");
  invariant(
    pull?.state === "open" && pull?.merged === false,
    "release-head pull request is not open",
  );
  invariant(pull?.draft === false, "release-head pull request is a draft");
  invariant(
    pull?.base?.ref === RELEASE_AUTOMATION_CONTRACT.defaultBranch &&
      pull.base.repo?.full_name === RELEASE_AUTOMATION_CONTRACT.repository,
    "release-head pull-request base changed",
  );
  const baseSha = assertSha(pull.base.sha, "release-head pull-request base SHA");
  if (expectedBaseSha !== undefined) {
    invariant(baseSha === expectedBaseSha, "release-head pull-request base changed");
  }
  invariant(pull?.head?.sha === context.headSha, "release-head pull-request head changed");
  assertString(pull?.head?.ref, "release-head pull-request head branch");
  assertString(pull?.head?.repo?.full_name, "release-head pull-request head repository");
  return baseSha;
}

function releaseHeadRecoveryContext(env, suppliedInputs) {
  const github = baseGithubContext(
    env,
    RELEASE_AUTOMATION_CONTRACT.sealWorkflowPath,
    "workflow_dispatch",
  );
  requiredEnvironment(env, ["GITHUB_RUN_ATTEMPT", "GITHUB_RUN_ID"]);
  const values = suppliedInputs ?? {
    prNumber: env.RELEASE_HEAD_PR_NUMBER,
    baseSha: env.RELEASE_HEAD_BASE_SHA,
    headSha: env.RELEASE_HEAD_SHA,
    sourceSha: env.RELEASE_HEAD_MERGED_SOURCE_SHA,
  };
  const context = {
    ...github,
    prNumber: assertPositiveInteger(values.prNumber, "release-head PR number"),
    baseSha: assertSha(values.baseSha, "release-head base SHA"),
    headSha: assertSha(values.headSha, "release-head SHA"),
    sourceSha: assertSha(values.sourceSha, "release-head merged source SHA"),
    workflowRunId: assertPositiveInteger(env.GITHUB_RUN_ID, "seal workflow run ID"),
    workflowRunAttempt: assertPositiveInteger(env.GITHUB_RUN_ATTEMPT, "seal workflow run attempt"),
  };
  invariant(context.headSha !== context.baseSha, "release head SHA equals its base SHA");
  invariant(
    context.sourceSha !== context.baseSha && context.sourceSha !== context.headSha,
    "merged source SHA is not distinct from the reviewed base and head",
  );
  return context;
}

function assertRecoveryReleasePull(pull, context, expected) {
  // A hotfix/* PR merged into protected production is the only non-main
  // release source; its retained head is recovered against production.
  const hotfix = pull?.base?.ref === RELEASE_AUTOMATION_CONTRACT.productionBranch;
  const identity = assertMergedPull(pull, {
    pullNumber: context.prNumber,
    sourceSha: context.sourceSha,
    baseRef: hotfix ? RELEASE_AUTOMATION_CONTRACT.productionBranch : undefined,
  });
  invariant(identity.baseSha === context.baseSha, "release-head recovery base SHA changed");
  invariant(identity.headSha === context.headSha, "release-head recovery head SHA changed");
  const headRef = assertString(pull?.head?.ref, "release-head recovery pull-request head branch");
  const headRepository = assertString(
    pull?.head?.repo?.full_name,
    "release-head recovery pull-request head repository",
  );
  if (hotfix) {
    invariant(
      headRef.startsWith(RELEASE_AUTOMATION_CONTRACT.hotfixHeadPrefix) &&
        headRef.length > RELEASE_AUTOMATION_CONTRACT.hotfixHeadPrefix.length &&
        headRepository === RELEASE_AUTOMATION_CONTRACT.repository,
      "release-head recovery into production requires a hotfix/* head in this repository",
    );
  }
  if (expected !== undefined) {
    assertIdentity(pull?.user, expected.author, "release-head recovery pull-request author");
    invariant(
      headRef === expected.headRef,
      "release-head recovery pull-request head branch changed",
    );
    invariant(
      headRepository === expected.headRepository,
      "release-head recovery pull-request head repository changed",
    );
  }
  return { ...identity, headRef, headRepository, hotfix };
}

// Operator guidance for a release dispatch whose controller cannot run it. The
// controller is a retained main commit, and the workflow runs from its tag.
// A lane=release controller must also contain source_sha; a hotfix source is a
// production commit, so its controller only needs to be retained main code.
export function retainedControllerHint(controllerSha, hotfix = false) {
  return (
    `. Dispatch release workflows with --ref ${releaseHeadTagName(controllerSha)} and ` +
    "controller_sha set to that same commit: " +
    (hotfix ? "a main commit " : "a main commit that already contains source_sha, ") +
    "retained by retain-release-controller.yml (run retain-release-controller.yml on main " +
    "first to retain the current main tip)"
  );
}

// The controller's immutable release is created only by retain-release-controller.yml;
// a hand-pushed opengeni-release-head tag alone is not retention.
export async function readRetainedControllerRelease(api, controllerSha, hotfix = false) {
  const tag = releaseHeadTagName(controllerSha);
  const release = await api.getOptional(repositoryPath(`/releases/tags/${tag}`));
  invariant(
    release !== null,
    `release controller ${controllerSha} has no immutable release for ${tag}, so ` +
      "retain-release-controller.yml never retained it (a pushed tag alone is not retention)" +
      retainedControllerHint(controllerSha, hotfix),
  );
  return release;
}

async function readOptionalReleaseHeadEvidence(api, headSha) {
  const name = releaseHeadTagName(headSha);
  const ref = `refs/tags/${name}`;
  const [retainedRef, retainedRelease] = await Promise.all([
    api.getOptional(repositoryPath(`/git/ref/tags/${name}`)),
    api.getOptional(repositoryPath(`/releases/tags/${name}`)),
  ]);
  invariant(
    (retainedRef === null) === (retainedRelease === null),
    "release head recovery evidence is only partially present",
  );
  if (retainedRef === null) return null;
  const retainedName = assertReleaseHeadRef(retainedRef, headSha);
  const release = assertReleaseHeadRelease(retainedRelease, headSha);
  return {
    releaseHead: { name: retainedName, ref, sha: headSha },
    releaseHeadRelease: release,
  };
}

async function readExistingReleaseHeadEvidence(api, headSha) {
  const evidence = await readOptionalReleaseHeadEvidence(api, headSha);
  invariant(evidence !== null, "release head recovery evidence is absent");
  return evidence;
}

export async function recoverReleaseHeadEvidence(options = {}) {
  const env = options.env ?? process.env;
  const logger = options.logger ?? console;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const context = releaseHeadRecoveryContext(env, options.inputs);
  const api = githubClient(fetchImpl, context.token);
  const [repository, main, pull] = await Promise.all([
    api.get(repositoryPath("")),
    api.get(repositoryPath(`/git/ref/heads/${RELEASE_AUTOMATION_CONTRACT.defaultBranch}`)),
    api.get(repositoryPath(`/pulls/${context.prNumber}`)),
  ]);
  assertRepository(repository);
  assertMainRef(main, context.sha, "release-head recovery default branch");
  const pullIdentity = assertRecoveryReleasePull(pull, context);
  const [source, head, timeline] = await Promise.all([
    api
      .get(repositoryPath(`/git/commits/${context.sourceSha}`))
      .then((value) => assertCommit(value, context.sourceSha, "release-head merged source")),
    api
      .get(repositoryPath(`/git/commits/${context.headSha}`))
      .then((value) => assertCommit(value, context.headSha, "release-head reviewed head")),
    paginatedArray(
      api,
      repositoryPath(`/issues/${context.prNumber}/timeline`),
      "release-head pull-request timeline",
    ),
  ]);
  assertProviderMergeEvent(timeline, context.sourceSha, pullIdentity);
  // A provider squash can be based on a newer, disjoint main commit than the
  // PR's event base. In that case the merged source tree correctly contains
  // both the reviewed head delta and the intervening main delta, so whole-tree
  // equality is not a valid retention precondition. The provider-owned merged
  // PR identity and timeline event above bind the exact base, head, merge SHA,
  // actor, and timestamp; historical source admission below independently
  // proves the reviewed base→head file manifest. The ordinary release verifier
  // remains responsible for proving the final source composition.
  const mergeMethod =
    source.treeSha === head.treeSha
      ? await classifyMergeOutcome(api, source, pullIdentity)
      : "provider-verified-moving-main";
  if (pullIdentity.hotfix) {
    const production = RELEASE_AUTOMATION_CONTRACT.productionBranch;
    await assertSourceAncestorOfCurrentMain(
      api,
      context.sourceSha,
      directMainRefSha(
        await api.get(repositoryPath(`/git/ref/heads/${production}`)),
        "release-head recovery production",
        production,
      ),
      "release-head recovery production",
      "hotfix source",
    );
  } else {
    await assertSourceAncestorOfCurrentMain(api, context.sourceSha, context.sha);
  }
  const historicalAdmission = await verifyHistoricalSourceAdmission({
    number: context.prNumber,
    baseSha: context.baseSha,
    headSha: context.headSha,
    headRef: pull.head.ref,
    headRepository: pull.head.repo.full_name,
    token: context.token,
    fetchImpl,
    logger,
  });
  const initialEvidence = await readOptionalReleaseHeadEvidence(api, context.headSha);
  const [preMutationMain, preMutationPull, preMutationEvidence, preMutationChecks] =
    await Promise.all([
      api.get(repositoryPath(`/git/ref/heads/${RELEASE_AUTOMATION_CONTRACT.defaultBranch}`)),
      api.get(repositoryPath(`/pulls/${context.prNumber}`)),
      readOptionalReleaseHeadEvidence(api, context.headSha),
      paginatedCheckRuns(api, context.headSha),
    ]);
  assertMainRef(preMutationMain, context.sha, "pre-mutation release-head recovery default branch");
  assertRecoveryReleasePull(preMutationPull, context, pullIdentity);
  invariant(
    JSON.stringify(preMutationEvidence) === JSON.stringify(initialEvidence),
    "release head evidence moved before recovery mutation",
  );
  let existingRetention;
  if (initialEvidence === null) {
    invariant(
      preMutationChecks.every(
        (check) => check?.name !== RELEASE_AUTOMATION_CONTRACT.checks.releaseHeadRetention,
      ),
      "release head retention check exists without retained evidence",
    );
  } else {
    const retentionContext = {
      ...context,
      releaseHeadRelease: initialEvidence.releaseHeadRelease,
    };
    existingRetention = await findCheckRun(
      api,
      retentionContext,
      checkIdentity("release-head-retention", retentionContext),
    );
  }

  const { releaseHead, releaseHeadRelease } = initialEvidence ?? {
    releaseHead: await createReleaseHeadRef(api, context.headSha),
    releaseHeadRelease: await createReleaseHeadRelease(api, context.headSha),
  };

  const now = options.now ?? (() => new Date());
  const checkContext = { ...context, releaseHeadRelease };
  const recoveryStarted = await upsertCheckRun(
    api,
    checkContext,
    "source-admission-recovery",
    {
      status: "in_progress",
      title: "Recovering exact historical source admission",
      summary:
        `Reconstructing base ${context.baseSha} to head ${context.headSha}; ` +
        `manifest ${historicalAdmission.manifestSha256}.`,
    },
    now,
  );
  const recoveryCompleted = await upsertCheckRun(
    api,
    checkContext,
    "source-admission-recovery",
    {
      status: "completed",
      conclusion: "success",
      title: "Historical source admission recovered",
      summary:
        `PR #${context.prNumber} exact base/head tree delta is provider-complete; ` +
        `manifest ${historicalAdmission.manifestSha256}.`,
    },
    now,
    recoveryStarted,
  );
  const sourceAdmissionIdentity = checkIdentity("source-admission-recovery", checkContext);
  const sourceAdmission = assertSuccessfulCheckRun(
    recoveryCompleted ?? (await findCheckRun(api, checkContext, sourceAdmissionIdentity)),
    RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
    context.headSha,
    sourceAdmissionIdentity.externalId,
  );
  let retentionStarted;
  if (!existingRetention) {
    retentionStarted = await upsertCheckRun(
      api,
      checkContext,
      "release-head-retention",
      {
        status: "in_progress",
        title: "Recovering immutable release-head retention evidence",
        summary:
          `Recovering the provider check for retained head ${context.headSha} ` +
          `from merged source ${context.sourceSha}.`,
      },
      now,
    );
  }

  const [terminalMain, terminalPull, terminalEvidence] = await Promise.all([
    api.get(repositoryPath(`/git/ref/heads/${RELEASE_AUTOMATION_CONTRACT.defaultBranch}`)),
    api.get(repositoryPath(`/pulls/${context.prNumber}`)),
    readExistingReleaseHeadEvidence(api, context.headSha),
  ]);
  assertMainRef(terminalMain, context.sha, "terminal release-head recovery default branch");
  assertRecoveryReleasePull(terminalPull, context, pullIdentity);
  invariant(
    JSON.stringify(terminalEvidence.releaseHead) === JSON.stringify(releaseHead),
    "release head ref moved during recovery",
  );
  invariant(
    JSON.stringify(terminalEvidence.releaseHeadRelease) === JSON.stringify(releaseHeadRelease),
    "release head immutable release moved during recovery",
  );
  if (!existingRetention) {
    await upsertCheckRun(
      api,
      checkContext,
      "release-head-retention",
      {
        status: "completed",
        conclusion: "success",
        title: "Release head retention evidence recovered",
        summary:
          `PR #${context.prNumber} exact head ${context.headSha} remains retained at ` +
          `${releaseHead.ref} by immutable prerelease ${releaseHeadRelease.id}; ` +
          `the accepted merge source is ${context.sourceSha}.`,
      },
      now,
      retentionStarted,
    );
  }
  logger.log(
    `Recovered release-head retention check for ${context.headSha} ` +
      `from merged source ${context.sourceSha}.`,
  );
  return {
    ...context,
    mergeMethod,
    sourceAdmission,
    releaseHead,
    releaseHeadRelease,
  };
}

export async function sealReleaseHeadEvidence(options = {}) {
  const env = options.env ?? process.env;
  const logger = options.logger ?? console;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const context = releaseHeadSealContext(env, options.inputs);
  const api = githubClient(fetchImpl, context.token);
  const [repository, main, pull] = await Promise.all([
    api.get(repositoryPath("")),
    api.get(repositoryPath(`/git/ref/heads/${RELEASE_AUTOMATION_CONTRACT.defaultBranch}`)),
    api.get(repositoryPath(`/pulls/${context.prNumber}`)),
  ]);
  assertRepository(repository);
  assertMainRef(main, context.baseSha, "release-head default branch");
  const pullBaseSha = assertOpenReleasePull(pull, context);

  const admission = await verifySourceAdmission({
    ...syntheticSourceAdmissionContext(context, pull),
    fetchImpl,
    logger,
  });
  invariant(
    admission.workflowSha === context.baseSha,
    "source admission returned another workflow SHA",
  );
  invariant(admission.baseSha === pullBaseSha, "source admission returned another PR base SHA");
  invariant(admission.headSha === context.headSha, "source admission returned another head SHA");
  const sourceAdmission = assertSuccessfulCheck(
    await paginatedCheckRuns(api, context.headSha),
    RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
    context.headSha,
  );
  const releaseHead = await ensureReleaseHeadRef(api, context.headSha);
  const releaseHeadRelease = await ensureReleaseHeadRelease(api, context.headSha);

  const now = options.now ?? (() => new Date());
  await upsertCheckRun(
    api,
    { ...context, releaseHeadRelease },
    "release-head-retention",
    {
      status: "in_progress",
      title: "Verifying immutable release-head retention",
      summary: `Verifying retained release head ${context.headSha} for PR #${context.prNumber}.`,
    },
    now,
  );
  const [terminalMain, terminalPull] = await Promise.all([
    api.get(repositoryPath(`/git/ref/heads/${RELEASE_AUTOMATION_CONTRACT.defaultBranch}`)),
    api.get(repositoryPath(`/pulls/${context.prNumber}`)),
  ]);
  assertMainRef(terminalMain, context.baseSha, "terminal release-head default branch");
  assertOpenReleasePull(terminalPull, context, pullBaseSha);
  const terminalReleaseHeadName = assertReleaseHeadRef(
    await api.get(repositoryPath(`/git/ref/tags/${releaseHead.name}`)),
    context.headSha,
  );
  const terminalReleaseHeadRelease = assertReleaseHeadRelease(
    await api.get(repositoryPath(`/releases/tags/${releaseHead.name}`)),
    context.headSha,
  );
  const terminalReleaseHead = {
    name: terminalReleaseHeadName,
    ref: `refs/tags/${terminalReleaseHeadName}`,
    sha: context.headSha,
  };
  invariant(
    JSON.stringify(terminalReleaseHeadRelease) === JSON.stringify(releaseHeadRelease),
    "release head immutable release moved during sealing",
  );
  invariant(
    JSON.stringify(terminalReleaseHead) === JSON.stringify(releaseHead),
    "release head ref moved during sealing",
  );
  await upsertCheckRun(
    api,
    { ...context, releaseHeadRelease: terminalReleaseHeadRelease },
    "release-head-retention",
    {
      status: "completed",
      conclusion: "success",
      title: "Release head retained immutably",
      summary:
        `PR #${context.prNumber} exact head ${context.headSha} is retained at ${releaseHead.ref} ` +
        `by immutable prerelease ${releaseHeadRelease.id}.`,
    },
    now,
  );
  logger.log(
    `Sealed release head ${context.headSha} for PR #${context.prNumber} at ${releaseHead.ref}.`,
  );
  return {
    ...context,
    admission,
    sourceAdmission,
    releaseHead,
    releaseHeadRelease,
  };
}

function retainedControllerContext(env, suppliedControllerSha) {
  const github = baseGithubContext(
    env,
    RELEASE_AUTOMATION_CONTRACT.retainControllerWorkflowPath,
    "workflow_dispatch",
  );
  requiredEnvironment(env, ["GITHUB_REF"]);
  const controllerSha = assertSha(
    suppliedControllerSha ?? env.RELEASE_CONTROLLER_SHA,
    "retained controller SHA",
  );
  invariant(
    env.GITHUB_REF === `refs/heads/${RELEASE_AUTOMATION_CONTRACT.defaultBranch}`,
    "retained controller workflow is not running from the default branch",
  );
  invariant(github.sha === controllerSha, "retained controller differs from workflow SHA");
  return { ...github, controllerSha };
}

export async function retainCurrentMainControllerEvidence(options = {}) {
  const env = options.env ?? process.env;
  const logger = options.logger ?? console;
  const context = retainedControllerContext(env, options.controllerSha);
  const api = githubClient(options.fetchImpl ?? globalThis.fetch, context.token);
  const [repository, main, controller] = await Promise.all([
    api.get(repositoryPath("")),
    api.get(repositoryPath(`/git/ref/heads/${RELEASE_AUTOMATION_CONTRACT.defaultBranch}`)),
    api.get(repositoryPath(`/git/commits/${context.controllerSha}`)),
  ]);
  assertRepository(repository);
  assertMainRef(main, context.controllerSha, "retained controller default branch");
  assertCommit(controller, context.controllerSha, "retained controller commit");

  const releaseHead = await ensureReleaseHeadRef(api, context.controllerSha);
  const releaseHeadRelease = await ensureReleaseHeadRelease(api, context.controllerSha);
  const [terminalMain, terminalRef, terminalRelease] = await Promise.all([
    api.get(repositoryPath(`/git/ref/heads/${RELEASE_AUTOMATION_CONTRACT.defaultBranch}`)),
    api.get(repositoryPath(`/git/ref/tags/${releaseHead.name}`)),
    api.get(repositoryPath(`/releases/tags/${releaseHead.name}`)),
  ]);
  assertMainRef(terminalMain, context.controllerSha, "terminal retained controller default branch");
  assertReleaseHeadRef(terminalRef, context.controllerSha);
  const verifiedRelease = assertReleaseHeadRelease(terminalRelease, context.controllerSha);
  invariant(
    JSON.stringify(verifiedRelease) === JSON.stringify(releaseHeadRelease),
    "retained controller immutable release moved during retention",
  );
  logger.log(`Retained current main ${context.controllerSha} as an immutable release controller.`);
  return { ...context, releaseHead, releaseHeadRelease };
}
