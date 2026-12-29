import { assertSha, invariant } from "./assertions.mjs";
import { repositoryPath } from "./context.mjs";
import { RELEASE_AUTOMATION_CONTRACT, retryableVersionProjectionErrors } from "./contract.mjs";
import { assertIdentity } from "./github.mjs";
import { assertMainRef } from "./main-ref.mjs";

export function assertVersionPull(pull, expected) {
  const expectedNumber = expected.prNumber ?? expected.number;
  invariant(pull?.number === expectedNumber, "Version PR number changed");
  invariant(pull?.state === "open" && pull?.merged === false, "Version PR is not open");
  invariant(pull?.draft === false, "Version PR is a draft");
  assertIdentity(pull?.user, RELEASE_AUTOMATION_CONTRACT.versionAuthor, "Version PR author");
  invariant(
    pull?.base?.ref === RELEASE_AUTOMATION_CONTRACT.defaultBranch,
    "Version PR base branch changed",
  );
  invariant(
    pull?.base?.repo?.full_name === RELEASE_AUTOMATION_CONTRACT.repository,
    "Version PR base repository changed",
  );
  invariant(pull?.base?.sha === expected.baseSha, "Version PR base SHA changed");
  invariant(
    pull?.head?.ref === RELEASE_AUTOMATION_CONTRACT.versionBranch,
    "Version PR head branch changed",
  );
  invariant(
    pull?.head?.repo?.full_name === RELEASE_AUTOMATION_CONTRACT.repository,
    "Version PR is not from the base repository",
  );
  const headSha = assertSha(pull?.head?.sha, "Version PR head SHA");
  invariant(headSha !== expected.baseSha, "Version PR head does not differ from its base");
  if (expected.headSha !== undefined)
    invariant(headSha === expected.headSha, "Version PR head SHA changed");
  invariant(
    Number.isSafeInteger(pull?.commits) && pull.commits > 0,
    "Version PR commit count is invalid",
  );
  invariant(
    Number.isSafeInteger(pull?.changed_files) && pull.changed_files > 0,
    "Version PR changed-file count is invalid",
  );
  return headSha;
}

function assertMergedVersionPull(pull, expected) {
  const expectedNumber = expected.prNumber ?? expected.number;
  invariant(pull?.number === expectedNumber, "merged Version PR number changed");
  invariant(pull?.state === "closed" && pull?.merged === true, "Version PR is not merged");
  invariant(pull?.draft === false, "merged Version PR is a draft");
  assertIdentity(pull?.user, RELEASE_AUTOMATION_CONTRACT.versionAuthor, "merged Version PR author");
  invariant(
    pull?.base?.ref === RELEASE_AUTOMATION_CONTRACT.defaultBranch,
    "merged Version PR base branch changed",
  );
  invariant(
    pull?.base?.repo?.full_name === RELEASE_AUTOMATION_CONTRACT.repository,
    "merged Version PR base repository changed",
  );
  invariant(pull?.base?.sha === expected.baseSha, "merged Version PR base SHA changed");
  invariant(
    pull?.head?.ref === RELEASE_AUTOMATION_CONTRACT.versionBranch,
    "merged Version PR head branch changed",
  );
  invariant(
    pull?.head?.repo?.full_name === RELEASE_AUTOMATION_CONTRACT.repository,
    "merged Version PR is not from the base repository",
  );
  invariant(pull?.head?.sha === expected.headSha, "merged Version PR head SHA changed");
  invariant(pull?.commits === 1, "merged Version PR is not one commit");
  invariant(
    Number.isSafeInteger(pull?.changed_files) && pull.changed_files > 0,
    "merged Version PR changed-file count is invalid",
  );
  return assertSha(pull?.merge_commit_sha, "merged Version PR commit SHA");
}

function versionBranchProjection(value) {
  invariant(
    value?.ref === `refs/heads/${RELEASE_AUTOMATION_CONTRACT.versionBranch}`,
    "Version branch ref changed",
  );
  invariant(value?.object?.type === "commit", "Version branch is not a direct commit ref");
  return assertSha(value.object.sha, "Version branch SHA");
}

function versionHeadParent(value, expectedHeadSha) {
  invariant(
    assertSha(value?.sha, "Version head commit SHA") === expectedHeadSha,
    "Version head changed",
  );
  invariant(
    Array.isArray(value?.parents) && value.parents.length === 1,
    "Version head is not one commit",
  );
  return assertSha(value.parents[0]?.sha, "Version head parent SHA");
}

export async function terminalVersionIdentity(api, context) {
  const [pull, versionBranch, headCommit] = await Promise.all([
    api.get(repositoryPath(`/pulls/${context.prNumber}`)),
    api.get(repositoryPath(`/git/ref/heads/${RELEASE_AUTOMATION_CONTRACT.versionBranch}`)),
    api.get(repositoryPath(`/git/commits/${context.headSha}`)),
  ]);
  assertVersionPull(pull, context);
  invariant(
    versionBranchProjection(versionBranch) === context.headSha,
    "terminal Version branch changed",
  );
  invariant(
    versionHeadParent(headCommit, context.headSha) === context.baseSha,
    "terminal Version head parent changed",
  );
  return pull;
}

async function terminalMergedVersionIdentity(api, context, pull) {
  const mergeSha = assertMergedVersionPull(pull, context);
  const [headCommit, mergeCommit] = await Promise.all([
    api.get(repositoryPath(`/git/commits/${context.headSha}`)),
    api.get(repositoryPath(`/git/commits/${mergeSha}`)),
  ]);
  invariant(
    versionHeadParent(headCommit, context.headSha) === context.baseSha,
    "merged Version head parent changed",
  );
  invariant(
    assertSha(headCommit?.tree?.sha, "merged Version head tree SHA") ===
      assertSha(mergeCommit?.tree?.sha, "merged Version commit tree SHA"),
    "merged Version commit tree differs from its exact head",
  );
  invariant(
    assertSha(mergeCommit?.sha, "merged Version commit SHA") === mergeSha,
    "merged Version commit changed",
  );
  invariant(
    Array.isArray(mergeCommit?.parents) &&
      ((mergeCommit.parents.length === 1 && mergeCommit.parents[0]?.sha === context.baseSha) ||
        (mergeCommit.parents.length === 2 &&
          mergeCommit.parents[0]?.sha === context.baseSha &&
          mergeCommit.parents[1]?.sha === context.headSha)),
    "merged Version commit topology changed",
  );
  return pull;
}

export async function terminalCompletableVersionIdentity(api, context) {
  try {
    return await terminalVersionIdentity(api, context);
  } catch (openError) {
    // Completion can race the approved merge and automatic deletion/reuse of
    // changeset-release/main. Accept only provider-proved exact-tree landing.
    const pull = await api.get(repositoryPath(`/pulls/${context.prNumber}`));
    if (pull?.state !== "closed" || pull?.merged !== true) throw openError;
    return terminalMergedVersionIdentity(api, context, pull);
  }
}

export async function convergedVersionHeadSha(api, context, options = {}) {
  const attempts = options.attempts ?? 30;
  const delayMs = options.delayMs ?? 1_000;
  const sleep =
    options.sleep ??
    ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  invariant(
    Number.isSafeInteger(attempts) && attempts > 0,
    "Version PR projection attempts are invalid",
  );
  invariant(
    Number.isSafeInteger(delayMs) && delayMs >= 0,
    "Version PR projection delay is invalid",
  );
  invariant(typeof sleep === "function", "Version PR projection sleep is invalid");

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const [main, pull] = await Promise.all([
      api.get(repositoryPath(`/git/ref/heads/${RELEASE_AUTOMATION_CONTRACT.defaultBranch}`)),
      api.get(repositoryPath(`/pulls/${context.prNumber}`)),
    ]);
    // A moving main is never eventual-consistency lag. Fail immediately instead
    // of waiting against a source run that is no longer current.
    assertMainRef(main, context.baseSha);
    let headSha;
    try {
      headSha = assertVersionPull(pull, context);
    } catch (error) {
      const retryable =
        error instanceof Error && retryableVersionProjectionErrors.has(error.message);
      if (!retryable || attempt === attempts) throw error;
      await sleep(delayMs);
      continue;
    }

    const [versionBranch, headCommit] = await Promise.all([
      api.get(repositoryPath(`/git/ref/heads/${RELEASE_AUTOMATION_CONTRACT.versionBranch}`)),
      api.get(repositoryPath(`/git/commits/${headSha}`)),
    ]);
    const branchSha = versionBranchProjection(versionBranch);
    const parentSha = versionHeadParent(headCommit, headSha);
    if (branchSha === headSha && parentSha === context.baseSha) return headSha;
    if (attempt === attempts) {
      throw new Error(
        `Version PR #${context.prNumber} base/head topology did not converge after ${attempts} attempts`,
      );
    }
    await sleep(delayMs);
  }
  throw new Error("Version PR projection did not converge");
}
