import { createHash } from "node:crypto";
import { directTreeManifest } from "../check-source-admission.mjs";
import { assertSha, invariant } from "./assertions.mjs";
import { repositoryPath } from "./context.mjs";
import { allowedReleaseTreeBlobModes } from "./contract.mjs";
import { assertSourceAncestorOfCurrentMain } from "./main-ref.mjs";
import { assertCommit, validateLinearCompare } from "./merge-provenance.mjs";

// Keep this release-only parser local. The hotfix admission workflow fetches
// check-source-admission.mjs from the immutable production base, so changing
// that helper's bytes on main would disable hotfix admission until production
// caught up with the new digest.
export function canonicalReleaseLeafMap(value, expectedSha, label) {
  invariant(value?.sha === expectedSha, `${label} identity changed`);
  invariant(value?.truncated === false, `${label} is truncated`);
  invariant(Array.isArray(value?.tree), `${label} entries are missing`);
  const out = new Map();
  for (const entry of value.tree) {
    invariant(entry !== null && typeof entry === "object", `${label} has an invalid entry`);
    if (entry.type === "tree") continue;
    invariant(
      typeof entry.path === "string" && entry.path.length > 0,
      `${label} has an invalid path`,
    );
    invariant(!out.has(entry.path), `${label} has a duplicate path`);
    const sha = assertSha(entry.sha, `${label} object ${entry.path}`);
    if (entry.type === "blob") {
      invariant(
        allowedReleaseTreeBlobModes.has(entry.mode),
        `${label} has an invalid blob mode: ${entry.path}`,
      );
    } else {
      invariant(
        entry.type === "commit" && entry.mode === "160000",
        `${label} has an invalid leaf: ${entry.path}`,
      );
    }
    out.set(entry.path, { mode: entry.mode, type: entry.type, sha });
  }
  return out;
}

export async function classifyMergeOutcome(api, source, pullIdentity) {
  const exactMerge =
    source.parents.length === 2 &&
    source.parents[0] === pullIdentity.baseSha &&
    source.parents[1] === pullIdentity.headSha;
  if (exactMerge) return "merge";

  const compare = await api.get(repositoryPath(`/compare/${pullIdentity.baseSha}...${source.sha}`));
  const sourceCommitCount = Number(compare?.ahead_by);
  validateLinearCompare(compare, pullIdentity.baseSha, source.sha, sourceCommitCount);
  invariant(
    sourceCommitCount === 1 || sourceCommitCount === pullIdentity.commitCount,
    "rewritten release source is neither an exact squash nor an exact rebase",
  );
  if (sourceCommitCount === 1) {
    invariant(
      source.parents.length === 1 && source.parents[0] === pullIdentity.baseSha,
      "squashed release source is not one commit on its exact PR base",
    );
    return pullIdentity.commitCount === 1 ? "single-commit-squash-or-rebase" : "squash";
  }
  invariant(sourceCommitCount > 1, "rebased release source is empty");
  return "rebase";
}

export function treeManifestSha256(manifest) {
  const text = `${manifest.map(({ line }) => line).join("\n")}\n`;
  return createHash("sha256").update(text).digest("hex");
}

export function manifestsMatch(left, right) {
  return (
    left.length === right.length && left.every((entry, index) => entry.line === right[index]?.line)
  );
}

export async function classifyReleaseSourceComposition(api, source, base, head, pullIdentity) {
  if (source.treeSha === head.treeSha) {
    return {
      mergeMethod: await classifyMergeOutcome(api, source, pullIdentity),
      sourceComposition: {
        type: "exact-reviewed-tree",
        reviewedTreeSha: head.treeSha,
      },
    };
  }

  const queuedMerge = source.parents.length === 2 && source.parents[1] === pullIdentity.headSha;
  invariant(
    source.parents.length === 1 || queuedMerge,
    "release source tree differs from the exact reviewed head and is not a moving-main squash or exact-head merge",
  );
  const integrationBaseSha = source.parents[0];
  // A merged PR's provider base may already be its landing parent. Its patch
  // still starts at the head/base merge base, not at that later target tree.
  const comparison = await api.get(
    repositoryPath(`/compare/${pullIdentity.baseSha}...${pullIdentity.headSha}`),
  );
  invariant(
    comparison?.base_commit?.sha === pullIdentity.baseSha &&
      comparison?.commits?.at(-1)?.sha === pullIdentity.headSha &&
      Number.isSafeInteger(comparison?.ahead_by) &&
      comparison.ahead_by > 0,
    "reviewed release patch comparison identity changed",
  );
  const patchBaseSha = assertSha(comparison?.merge_base_commit?.sha, "reviewed patch-base SHA");
  invariant(
    integrationBaseSha !== patchBaseSha,
    "release source tree differs from the exact reviewed head on its exact PR base",
  );
  await assertSourceAncestorOfCurrentMain(
    api,
    pullIdentity.baseSha,
    integrationBaseSha,
    "moving-main integration base",
    "reviewed base",
  );
  const integrationBase = assertCommit(
    await api.get(repositoryPath(`/git/commits/${integrationBaseSha}`)),
    integrationBaseSha,
    "moving-main integration-base commit",
  );
  const patchBase =
    patchBaseSha === base.sha
      ? base
      : assertCommit(
          await api.get(repositoryPath(`/git/commits/${patchBaseSha}`)),
          patchBaseSha,
          "reviewed patch-base commit",
        );
  const [baseTree, headTree, integrationBaseTree, sourceTree] = await Promise.all([
    api.get(repositoryPath(`/git/trees/${patchBase.treeSha}?recursive=1`)),
    api.get(repositoryPath(`/git/trees/${head.treeSha}?recursive=1`)),
    api.get(repositoryPath(`/git/trees/${integrationBase.treeSha}?recursive=1`)),
    api.get(repositoryPath(`/git/trees/${source.treeSha}?recursive=1`)),
  ]);
  const reviewedManifest = directTreeManifest(
    canonicalReleaseLeafMap(baseTree, patchBase.treeSha, "reviewed patch-base tree"),
    canonicalReleaseLeafMap(headTree, head.treeSha, "reviewed head tree"),
  );
  const landedManifest = directTreeManifest(
    canonicalReleaseLeafMap(
      integrationBaseTree,
      integrationBase.treeSha,
      "moving-main integration-base tree",
    ),
    canonicalReleaseLeafMap(sourceTree, source.treeSha, "moving-main release source tree"),
  );
  invariant(reviewedManifest.length > 0, "reviewed release tree delta is empty");
  // A PR whose patch its target branch already contained (an earlier PR or a
  // promotion landed the same change) merges as a no-op. Its reviewed delta
  // never landed, so it is refused like any other mismatch; say why.
  invariant(
    landedManifest.length > 0,
    "release source tree differs from the exact reviewed moving-main composition: source " +
      `${source.sha} changed nothing on its first parent ${integrationBaseSha}, because that ` +
      "branch already contained this reviewed patch (for example from an earlier PR or a " +
      "promotion with the same change), so it has nothing new to release. Release the change " +
      "through the source that first carried it: on production, the lane=release candidate " +
      "of its Version source or the earlier hotfix merge",
  );
  invariant(
    manifestsMatch(reviewedManifest, landedManifest),
    "release source tree differs from the exact reviewed moving-main composition",
  );
  return {
    mergeMethod: queuedMerge
      ? "provider-verified-moving-main-merge"
      : "provider-verified-moving-main-squash",
    sourceComposition: {
      type: "exact-reviewed-delta-on-moving-main",
      patchBaseSha,
      integrationBaseSha,
      integrationBaseTreeSha: integrationBase.treeSha,
      manifestSha256: treeManifestSha256(reviewedManifest),
      pathCount: reviewedManifest.length,
    },
  };
}
