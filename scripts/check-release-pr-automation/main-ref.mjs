import { assertSha, invariant } from "./assertions.mjs";
import { repositoryPath } from "./context.mjs";
import { RELEASE_AUTOMATION_CONTRACT } from "./contract.mjs";

export function assertMainRef(value, expectedSha, label = "default branch") {
  const actualSha = directMainRefSha(value, label);
  invariant(actualSha === expectedSha, `${label} differs from the admitted base SHA`);
}

export function directMainRefSha(
  value,
  label = "default branch",
  branch = RELEASE_AUTOMATION_CONTRACT.defaultBranch,
) {
  invariant(value?.ref === `refs/heads/${branch}`, `${label} ref changed`);
  invariant(value?.object?.type === "commit", `${label} is not a direct commit ref`);
  return assertSha(value.object.sha, `${label} SHA`);
}

export async function assertSourceAncestorOfCurrentMain(
  api,
  sourceSha,
  currentMainSha,
  label = "current main",
  sourceLabel = "merged source",
  hint = "",
) {
  if (sourceSha === currentMainSha) return;
  const comparison = await api.get(repositoryPath(`/compare/${sourceSha}...${currentMainSha}`));
  invariant(comparison?.status === "ahead", `${label} is not ahead of the ${sourceLabel}${hint}`);
  invariant(
    comparison?.base_commit?.sha === sourceSha && comparison?.merge_base_commit?.sha === sourceSha,
    `${label} does not retain the ${sourceLabel} as its exact ancestor${hint}`,
  );
  invariant(comparison?.behind_by === 0, `${label} is behind the ${sourceLabel}${hint}`);
  invariant(
    Number.isSafeInteger(comparison?.ahead_by) && comparison.ahead_by > 0,
    `${label} ancestry distance is invalid`,
  );
  invariant(
    comparison?.total_commits === comparison.ahead_by,
    `${label} ancestry comparison is incomplete`,
  );
}

export async function assertReleaseMainRef(api, value, sourceSha, label) {
  const currentMainSha = directMainRefSha(value, label);
  await assertSourceAncestorOfCurrentMain(api, sourceSha, currentMainSha, label, "admitted source");
  return currentMainSha;
}
