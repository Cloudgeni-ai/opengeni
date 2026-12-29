import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directTreeManifest } from "../check-source-admission.mjs";
import {
  assertPositiveInteger,
  assertSha,
  assertString,
  assertTimestamp,
  invariant,
  record,
  requiredEnvironment,
} from "./assertions.mjs";
import { repositoryPath } from "./context.mjs";
import {
  RELEASE_AUTOMATION_CONTRACT,
  maximumPages,
  positiveIntegerPattern,
  recordsPerPage,
} from "./contract.mjs";
import { assertIdentity, paginatedArray, paginatedCheckRuns } from "./github.mjs";
import { assertReleaseMainRef, assertSourceAncestorOfCurrentMain } from "./main-ref.mjs";
import { assertCommit } from "./merge-provenance.mjs";
import {
  mergedSourceReview,
  readMergedReleasePull,
  readRetainedReleaseController,
} from "./release-approval.mjs";
import {
  assertReleaseHeadRef,
  assertReleaseHeadRelease,
  releaseHeadTagName,
} from "./release-head-refs.mjs";
import { retainedControllerHint } from "./release-head-seal.mjs";
import { verifyDurableSourceAdmission, verifySuccessfulSourceChecks } from "./source-checks.mjs";
import {
  canonicalReleaseLeafMap,
  classifyReleaseSourceComposition,
  treeManifestSha256,
} from "./source-composition.mjs";

// ---------------------------------------------------------------------------
// Tested-descendant release admission.
//
// The merge batcher lands each PR as one squash commit (a Version PR as a true
// merge commit) after testing them together. A Version PR is its own singleton
// batch, but its own push CI may fail transiently, so a later fully green main
// tip that contains the Version merge must be releasable.
// The Version provenance SHA (the Version PR's own merge commit) keeps every
// exact reviewed-head/base/source-admission/topology proof; the released
// candidate SHA owns all CI, image and artifact evidence. Nothing proven for
// one commit is substituted for the other.
// ---------------------------------------------------------------------------

export function assertVersionProvenancePull(pull) {
  assertIdentity(
    pull?.user,
    RELEASE_AUTOMATION_CONTRACT.versionAuthor,
    "Version provenance pull-request author",
  );
  invariant(
    pull?.head?.ref === RELEASE_AUTOMATION_CONTRACT.versionBranch,
    "Version provenance pull request is not from the Version branch",
  );
  invariant(
    pull?.head?.repo?.full_name === RELEASE_AUTOMATION_CONTRACT.repository,
    "Version provenance pull request is not from the base repository",
  );
}

function descendantCommit(value, index) {
  const sha = assertSha(value?.sha, `descendant commit ${index}`);
  invariant(Array.isArray(value?.parents), `descendant commit ${sha} parents are missing`);
  return {
    sha,
    treeSha: assertSha(value?.commit?.tree?.sha, `descendant commit ${sha} tree SHA`),
    parents: value.parents.map((parent, parentIndex) =>
      assertSha(parent?.sha, `descendant commit ${sha} parent ${parentIndex}`),
    ),
  };
}

// Complete provider ancestry for provenance..candidate in bounded pages. The
// first-parent walk from the candidate must reach the provenance commit through
// squash commits and true two-parent merges only, each proven below to be one
// merged PR: direct pushes, octopus merges and a provenance reachable only
// through a side branch all fail closed.
async function readDescendantFirstParentMerges(api, provenanceSha, candidateSha) {
  const limits = RELEASE_AUTOMATION_CONTRACT.descendant;
  const maximumComparePages = Math.ceil(limits.maximumComparedCommits / recordsPerPage);
  const commits = [];
  let totalCommits;
  for (let page = 1; page <= maximumComparePages; page += 1) {
    const value = await api.get(
      repositoryPath(
        `/compare/${provenanceSha}...${candidateSha}?per_page=${recordsPerPage}&page=${page}`,
      ),
    );
    invariant(
      value?.status === "ahead",
      "release candidate is not strictly ahead of the Version provenance",
    );
    invariant(
      value?.base_commit?.sha === provenanceSha && value?.merge_base_commit?.sha === provenanceSha,
      "release candidate does not retain the Version provenance as its exact ancestor",
    );
    invariant(value?.behind_by === 0, "release candidate is behind the Version provenance");
    invariant(
      Number.isSafeInteger(value?.total_commits) &&
        value.total_commits > 0 &&
        value.ahead_by === value.total_commits,
      "descendant ancestry comparison is incomplete",
    );
    invariant(
      value.total_commits <= limits.maximumComparedCommits,
      `release candidate is more than ${limits.maximumComparedCommits} commits beyond the Version provenance; choose a nearer fully green tip`,
    );
    totalCommits ??= value.total_commits;
    invariant(
      value.total_commits === totalCommits,
      "descendant ancestry comparison changed during pagination",
    );
    invariant(Array.isArray(value.commits), "descendant ancestry commits are missing");
    commits.push(...value.commits);
    if (commits.length >= totalCommits) break;
    invariant(
      value.commits.length === recordsPerPage,
      "descendant ancestry comparison is incomplete",
    );
  }
  invariant(
    commits.length === totalCommits,
    "descendant ancestry comparison does not contain the complete commit range",
  );
  const bySha = new Map();
  for (const [index, value] of commits.entries()) {
    const commit = descendantCommit(value, index);
    invariant(!bySha.has(commit.sha), "descendant ancestry comparison has a duplicate commit");
    bySha.set(commit.sha, commit);
  }
  invariant(
    !bySha.has(provenanceSha) && bySha.has(candidateSha),
    "descendant ancestry comparison does not terminate at the release candidate",
  );
  const chain = [];
  for (let current = candidateSha; current !== provenanceSha;) {
    const commit = bySha.get(current);
    invariant(
      commit !== undefined,
      "Version provenance is not on the release candidate's first-parent main history",
    );
    invariant(
      commit.parents.length === 1 || commit.parents.length === 2,
      `intervening first-parent commit ${current} is not a squash or two-parent merge`,
    );
    chain.push(commit);
    invariant(
      chain.length <= limits.maximumInterveningMerges,
      `release candidate is more than ${limits.maximumInterveningMerges} merges beyond the Version provenance; choose a nearer fully green tip`,
    );
    current = commit.parents[0];
  }
  return chain.reverse();
}

// Every intervening commit must be the provider merge result of exactly one PR
// merged into main: a merge's second parent is the PR's exact head, and a
// squash names the head the merge-tree audit recomputes it from. A newer
// Version PR in the range makes the requested provenance stale.
async function verifyInterveningMergePull(api, merge) {
  const pulls = await paginatedArray(
    api,
    repositoryPath(`/commits/${merge.sha}/pulls`),
    "intervening merge associated pull requests",
  );
  invariant(
    pulls.length === 1,
    `intervening merge ${merge.sha} is not associated with exactly one pull request`,
  );
  const pull = record(pulls[0], "intervening merge pull request");
  const number = assertPositiveInteger(pull.number, "intervening pull-request number");
  invariant(
    pull.merge_commit_sha === merge.sha,
    `intervening merge ${merge.sha} is not the provider merge result of PR #${number}`,
  );
  invariant(pull.state === "closed", `intervening PR #${number} is not closed`);
  assertTimestamp(pull.merged_at, `intervening PR #${number} merge timestamp`);
  invariant(
    pull.base?.ref === RELEASE_AUTOMATION_CONTRACT.defaultBranch &&
      pull.base?.repo?.full_name === RELEASE_AUTOMATION_CONTRACT.repository,
    `intervening PR #${number} did not merge into protected main`,
  );
  invariant(
    merge.parents.length === 1 || pull.head?.sha === merge.parents[1],
    `intervening merge ${merge.sha} does not retain PR #${number}'s exact head`,
  );
  invariant(
    pull.head?.ref !== RELEASE_AUTOMATION_CONTRACT.versionBranch,
    `intervening merge ${merge.sha} lands competing Version PR #${number}; release that newer Version provenance instead`,
  );
  return Object.freeze({
    sha: merge.sha,
    treeSha: merge.treeSha,
    parents: Object.freeze([...merge.parents]),
    pullRequestNumber: number,
    headSha:
      merge.parents.length === 1
        ? assertSha(pull.head?.sha, `intervening PR #${number} head SHA`)
        : merge.parents[1],
  });
}

const pendingChangesetPattern = /^\.changeset\/[^/]+\.md$/;

// Released bytes must still carry the exact reviewed Version content: every
// path the Version PR changed keeps its reviewed leaf, and no later changeset
// makes the Version stale.
async function verifyVersionContentRetained(api, base, head, candidate) {
  const [baseTree, headTree, candidateTree] = await Promise.all([
    api.get(repositoryPath(`/git/trees/${base.treeSha}?recursive=1`)),
    api.get(repositoryPath(`/git/trees/${head.treeSha}?recursive=1`)),
    api.get(repositoryPath(`/git/trees/${candidate.treeSha}?recursive=1`)),
  ]);
  const reviewed = directTreeManifest(
    canonicalReleaseLeafMap(baseTree, base.treeSha, "reviewed Version base tree"),
    canonicalReleaseLeafMap(headTree, head.treeSha, "reviewed Version head tree"),
  );
  invariant(reviewed.length > 0, "reviewed Version tree delta is empty");
  const released = canonicalReleaseLeafMap(
    candidateTree,
    candidate.treeSha,
    "release candidate tree",
  );
  for (const entry of reviewed) {
    invariant(
      JSON.stringify(released.get(entry.path) ?? null) === JSON.stringify(entry.after),
      `release candidate changes reviewed Version content at ${entry.path}`,
    );
  }
  for (const path of released.keys()) {
    invariant(
      !pendingChangesetPattern.test(path) || path === ".changeset/README.md",
      `release candidate has a pending changeset after the Version provenance: ${path}`,
    );
  }
  return Object.freeze({
    reviewedPathCount: reviewed.length,
    reviewedManifestSha256: treeManifestSha256(reviewed),
  });
}

function gitAuditCommand(gitDir, args) {
  const result = spawnSync("git", args, {
    cwd: gitDir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      LC_ALL: "C",
    },
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
  invariant(result.error === undefined, `git ${args[0]} could not run`);
  return { status: result.status, stdout: result.stdout.trim() };
}

function gitAuditOutput(gitDir, args, message) {
  const result = gitAuditCommand(gitDir, args);
  invariant(result.status === 0, message);
  return result.stdout;
}

/**
 * Independently recompute every first-parent merge from the Version provenance
 * through the released candidate with `git merge-tree`, using local Git objects
 * fetched as data. A squash commit is recomputed from its parent and the PR head
 * in `squashHeads` (provider-proven). Hand-resolved, conflicting, unproven
 * single-parent or octopus commits and a provenance off the candidate's
 * first-parent chain fail closed.
 */
export function auditDescendantMergeContent({
  gitDir,
  provenanceSha,
  candidateSha,
  maximumMerges = RELEASE_AUTOMATION_CONTRACT.descendant.maximumInterveningMerges,
  squashHeads = {},
}) {
  assertString(gitDir, "descendant Git directory");
  assertSha(provenanceSha, "Version provenance SHA");
  assertSha(candidateSha, "release candidate SHA");
  invariant(provenanceSha !== candidateSha, "release candidate equals the Version provenance");
  invariant(
    gitAuditOutput(
      gitDir,
      ["rev-parse", "--is-shallow-repository"],
      "descendant Git history is unavailable",
    ) === "false",
    "descendant Git history is shallow",
  );
  for (const sha of [provenanceSha, candidateSha]) {
    invariant(
      gitAuditOutput(gitDir, ["cat-file", "-t", sha], `descendant Git object ${sha} is missing`) ===
        "commit",
      `descendant Git object ${sha} is not a commit`,
    );
  }
  invariant(
    gitAuditCommand(gitDir, ["merge-base", "--is-ancestor", provenanceSha, candidateSha]).status ===
      0,
    "release candidate does not contain the Version provenance commit",
  );
  const descendants = gitAuditOutput(
    gitDir,
    ["rev-list", "--first-parent", "--reverse", `${provenanceSha}..${candidateSha}`],
    "descendant first-parent history is unavailable",
  )
    .split("\n")
    .filter(Boolean);
  invariant(
    descendants.length > 0 && descendants.length <= maximumMerges,
    "descendant first-parent history length is outside the admitted bound",
  );
  invariant(
    descendants.at(-1) === candidateSha,
    "descendant history does not end at the candidate",
  );
  const merges = [];
  let expectedFirstParent = null;
  for (const sha of [provenanceSha, ...descendants]) {
    assertSha(sha, "descendant first-parent commit");
    const parents = gitAuditOutput(
      gitDir,
      ["rev-list", "--parents", "-n", "1", sha],
      `descendant commit ${sha} parents are unavailable`,
    )
      .split(" ")
      .slice(1);
    let sides = parents;
    if (parents.length === 1 && sha !== provenanceSha && Object.hasOwn(squashHeads, sha)) {
      const head = assertSha(squashHeads[sha], `squash ${sha} PR head`);
      invariant(
        gitAuditCommand(gitDir, ["cat-file", "-t", head]).stdout.trim() === "commit",
        `squash ${sha} PR head ${head} is missing`,
      );
      sides = [parents[0], head];
    }
    invariant(
      sides.length === 2,
      `descendant first-parent commit ${sha} is not a proven squash or two-parent merge`,
    );
    if (expectedFirstParent !== null) {
      invariant(
        parents[0] === expectedFirstParent,
        "Version provenance is not on the release candidate's first-parent main history",
      );
    }
    const recomputed = gitAuditCommand(gitDir, [
      "merge-tree",
      "--write-tree",
      "--no-messages",
      sides[0],
      sides[1],
    ]);
    invariant(
      recomputed.status === 0,
      `landed merge ${sha} cannot be recomputed without conflict resolution`,
    );
    const expectedTree = recomputed.stdout.split("\n")[0];
    const treeSha = gitAuditOutput(
      gitDir,
      ["rev-parse", `${sha}^{tree}`],
      `descendant commit ${sha} tree is unavailable`,
    );
    invariant(
      expectedTree === treeSha,
      `landed merge content mismatch at ${sha}: expected ${expectedTree}, got ${treeSha}`,
    );
    merges.push({ sha, parents, treeSha });
    expectedFirstParent = sha;
  }
  return { schemaVersion: 1, provenanceSha, candidateSha, merges };
}

function mergeListSha256(merges) {
  const text = merges
    .map(({ sha, parents, treeSha }) => `${sha}\t${parents.join(",")}\t${treeSha}`)
    .join("\n");
  return createHash("sha256").update(`${text}\n`).digest("hex");
}

// The local merge-tree audit must describe exactly the provider-proven chain.
function verifyMergeContentAudit(value, provenance, interveningMerges, candidateSha) {
  const audit = record(value, "descendant merge-content audit");
  invariant(audit.schemaVersion === 1, "descendant merge-content audit schema changed");
  invariant(
    audit.provenanceSha === provenance.sha && audit.candidateSha === candidateSha,
    "descendant merge-content audit covers another range",
  );
  invariant(Array.isArray(audit.merges), "descendant merge-content audit merges are missing");
  const expected = [provenance, ...interveningMerges];
  invariant(
    audit.merges.length === expected.length,
    "descendant merge-content audit differs from provider first-parent history",
  );
  for (const [index, merge] of expected.entries()) {
    const audited = record(audit.merges[index], "descendant merge-content audit entry");
    invariant(
      audited.sha === merge.sha &&
        audited.treeSha === merge.treeSha &&
        Array.isArray(audited.parents) &&
        audited.parents.length === merge.parents.length &&
        audited.parents.every((parent, parentIndex) => parent === merge.parents[parentIndex]),
      `descendant merge-content audit differs from provider evidence at ${merge.sha}`,
    );
  }
  return Object.freeze({
    method: "git-merge-tree-write-tree",
    auditedMergeCount: expected.length,
    mergesSha256: mergeListSha256(expected),
  });
}

function fullGreenAttemptUrl(runId, runAttempt) {
  return (
    `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}` +
    `/actions/runs/${runId}/attempts/${runAttempt}`
  );
}

// The fully green receipt is the GitHub Actions bot's `Full CI` commit status
// linking the exact authoritative push-run attempt. Queue/batch readiness never
// substitutes, and a foreign or conflicting `Full CI` status fails closed.
export async function verifyFullGreenStatus(api, sha, runId, runAttempt) {
  const context = RELEASE_AUTOMATION_CONTRACT.checks.fullGreenStatus;
  const statuses = await paginatedArray(
    api,
    repositoryPath(`/commits/${sha}/statuses`),
    "commit statuses",
  );
  const selected = statuses.filter((status) => status?.context === context);
  invariant(selected.length > 0, `${context} status is missing on ${sha}`);
  const runPrefix = `${fullGreenAttemptUrl(runId, "")}`;
  const parsed = selected.map((status) => {
    const creator = assertIdentity(
      status?.creator,
      RELEASE_AUTOMATION_CONTRACT.versionAuthor,
      `${context} status creator`,
    );
    invariant(
      creator.login === RELEASE_AUTOMATION_CONTRACT.versionAuthor.login,
      `${context} status was not created by the GitHub Actions bot`,
    );
    const targetUrl = assertString(status?.target_url, `${context} status target URL`);
    invariant(
      targetUrl.startsWith(runPrefix) &&
        positiveIntegerPattern.test(targetUrl.slice(runPrefix.length)),
      `${context} status references another workflow run`,
    );
    return {
      id: assertPositiveInteger(status?.id, `${context} status ID`),
      state: status?.state,
      targetUrl,
      createdAt: assertTimestamp(status?.created_at, `${context} status timestamp`),
    };
  });
  parsed.sort((left, right) => right.createdAt - left.createdAt || right.id - left.id);
  const latest = parsed[0];
  invariant(
    latest.state === "success" && latest.targetUrl === fullGreenAttemptUrl(runId, runAttempt),
    `latest ${context} status is not a success for the exact authoritative run attempt`,
  );
  return Object.freeze({
    context,
    id: latest.id,
    targetUrl: latest.targetUrl,
    createdAt: new Date(latest.createdAt).toISOString(),
  });
}

function readReceiptArchive(bytes, digest, receiptFile) {
  invariant(
    `sha256:${createHash("sha256").update(bytes).digest("hex")}` === digest,
    "downloaded receipt archive digest differs from GitHub metadata",
  );
  const directory = mkdtempSync(join(tmpdir(), "opengeni-release-receipt-"));
  try {
    const archive = join(directory, "receipt.zip");
    writeFileSync(archive, bytes);
    const list = spawnSync("unzip", ["-Z1", archive], {
      encoding: "utf8",
      timeout: 10000,
      maxBuffer: 128 * 1024,
    });
    invariant(list.status === 0, "cannot inspect release receipt ZIP");
    const names = list.stdout.trim().split("\n");
    const allowed =
      receiptFile === "canary-images.json" ? [receiptFile, "canary-images.sha256"] : [receiptFile];
    invariant(
      names.length === allowed.length &&
        new Set(names).size === names.length &&
        names.every((name) => allowed.includes(name)),
      "release receipt ZIP has unexpected or duplicate members",
    );
    const read = (name) => {
      const result = spawnSync("unzip", ["-p", archive, name], {
        timeout: 10000,
        maxBuffer: 128 * 1024,
      });
      invariant(result.status === 0, "cannot read release receipt ZIP member");
      return result.stdout;
    };
    const body = read(receiptFile);
    const receiptSha256 = createHash("sha256").update(body).digest("hex");
    if (receiptFile === "canary-images.json") {
      invariant(
        read("canary-images.sha256").toString("utf8").trim() ===
          `${receiptSha256}  canary-images.json`,
        "canary image receipt checksum differs",
      );
    }
    return { receipt: record(JSON.parse(body.toString("utf8")), receiptFile), receiptSha256 };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function verifyReceiptBody(receipt, file, sha, runId, runAttempt) {
  invariant(receipt.schemaVersion === 1, `${file} schema changed`);
  if (file === "full-green-main.json") {
    invariant(
      receipt.sha === sha && receipt.mode === "full",
      "full-green receipt names another source or mode",
    );
    // An attested main push recorded its batch's exact-tree result and skipped
    // its own test lanes (docs/merge-batcher.md "Main CI records the batch
    // result"). It stays valid green-main evidence for canary and merge-content
    // audits, but a release source needs the full suite on main.
    invariant(
      receipt.attestation === undefined,
      "full-green receipt reused Batch CI; a release source needs the full main suite",
    );
    invariant(
      assertPositiveInteger(receipt.runId, "full-green receipt run ID") === runId &&
        assertPositiveInteger(receipt.runAttempt, "full-green receipt attempt") === runAttempt &&
        receipt.url === fullGreenAttemptUrl(runId, runAttempt),
      "full-green receipt names another run attempt",
    );
    return;
  }
  invariant(
    receipt.source?.sha === sha &&
      receipt.source?.repository === RELEASE_AUTOMATION_CONTRACT.repository &&
      receipt.source?.ref === "refs/heads/main",
    "canary receipt names another source",
  );
  invariant(
    receipt.producer?.workflow === RELEASE_AUTOMATION_CONTRACT.ciWorkflowPath &&
      assertPositiveInteger(receipt.producer?.runId, "canary receipt run ID") === runId &&
      assertPositiveInteger(receipt.producer?.runAttempt, "canary receipt attempt") === runAttempt,
    "canary receipt names another run attempt",
  );
  invariant(receipt.imageTag === `canary-sha-${sha}`, "canary image tag names another source");
  assertString(receipt.chartVersion, "canary receipt chart version");
  for (const role of [
    "api",
    "worker",
    "web",
    "sandbox",
    "relay",
    "artifact-materializer",
    "artifact-outbox-dispatcher",
    "app-runtime",
    "desktop",
  ]) {
    // Main runs from before the app runtime was released carry no image for it.
    if (role === "app-runtime" && receipt.images?.[role] === undefined) continue;
    const image = record(receipt.images?.[role], `canary ${role} image`);
    invariant(
      image.repository === `ghcr.io/cloudgeni-ai/opengeni-${role}` &&
        /^sha256:[0-9a-f]{64}$/.test(image.digest ?? ""),
      `canary ${role} image identity is invalid`,
    );
  }
}

export async function verifyFullGreenArtifacts(api, sha, runId, runAttempt) {
  const limits = RELEASE_AUTOMATION_CONTRACT.descendant;
  const attempt = await api.get(repositoryPath(`/actions/runs/${runId}/attempts/${runAttempt}`));
  invariant(
    attempt.id === runId &&
      attempt.run_attempt === runAttempt &&
      attempt.head_sha === sha &&
      attempt.status === "completed" &&
      attempt.conclusion === "success",
    "receipt attempt identity changed",
  );
  const startedAt = assertTimestamp(attempt.run_started_at, "receipt attempt start");
  const artifacts = [];
  let totalCount;
  for (let page = 1; page <= maximumPages; page += 1) {
    const value = await api.get(
      repositoryPath(`/actions/runs/${runId}/artifacts?per_page=${recordsPerPage}&page=${page}`),
    );
    invariant(
      Array.isArray(value?.artifacts) && Number.isSafeInteger(value?.total_count),
      "full-green workflow artifact listing is invalid",
    );
    totalCount ??= value.total_count;
    invariant(value.total_count === totalCount, "full-green artifact listing changed");
    artifacts.push(...value.artifacts);
    if (artifacts.length >= totalCount || value.artifacts.length < recordsPerPage) break;
  }
  invariant(artifacts.length === totalCount, "full-green workflow artifact listing is incomplete");
  return Promise.all(
    [`${limits.fullGreenArtifactPrefix}${sha}`, `${limits.canaryImageArtifactPrefix}${sha}`].map(
      async (name) => {
        const selected = artifacts.filter((artifact) => artifact?.name === name);
        invariant(selected.length === 1, `${name} is not exactly one artifact of run ${runId}`);
        const artifact = selected[0];
        invariant(artifact.expired === false, `${name} has expired`);
        invariant(
          artifact.workflow_run?.id === runId &&
            artifact.workflow_run?.head_sha === sha &&
            artifact.workflow_run?.head_branch === RELEASE_AUTOMATION_CONTRACT.defaultBranch,
          `${name} is bound to another workflow run or commit`,
        );
        const digest = assertString(artifact.digest, `${name} digest`);
        invariant(/^sha256:[0-9a-f]{64}$/.test(digest), `${name} digest is invalid`);
        invariant(
          assertTimestamp(artifact.created_at, `${name} creation`) >= startedAt,
          `${name} predates the selected CI attempt`,
        );
        const file = name.startsWith(limits.fullGreenArtifactPrefix)
          ? "full-green-main.json"
          : "canary-images.json";
        const { receipt, receiptSha256 } = readReceiptArchive(
          await api.artifactBytes(artifact.id),
          digest,
          file,
        );
        verifyReceiptBody(receipt, file, sha, runId, runAttempt);
        return Object.freeze({
          name,
          id: assertPositiveInteger(artifact.id, `${name} artifact ID`),
          digest,
          receiptSha256,
        });
      },
    ),
  );
}

export async function verifyTestedDescendantRelease({ options, env, logger, context, api }) {
  const limits = RELEASE_AUTOMATION_CONTRACT.descendant;
  let auditMergeContent = options.auditMergeContent;
  if (auditMergeContent === undefined) {
    // Fail before any provider read when the merge-tree audit cannot run.
    requiredEnvironment(env, ["RELEASE_DESCENDANT_GIT_DIR"]);
    const gitDir = env.RELEASE_DESCENDANT_GIT_DIR;
    auditMergeContent = (input) => {
      // Squashed PR heads are not on main's history: fetch them as data.
      const missing = Object.values(input.squashHeads ?? {}).filter(
        (head) => gitAuditCommand(gitDir, ["cat-file", "-e", `${head}^{commit}`]).status !== 0,
      );
      if (missing.length > 0)
        gitAuditOutput(
          gitDir,
          ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "origin", ...missing],
          "squashed PR heads could not be fetched for the descendant merge audit",
        );
      return auditDescendantMergeContent({ gitDir, ...input });
    };
  }
  const { initialMainSha, controller, controllerRelease } = await readRetainedReleaseController(
    api,
    context,
  );
  const candidate = assertCommit(
    await api.get(repositoryPath(`/git/commits/${context.sourceSha}`)),
    context.sourceSha,
    "release candidate commit",
  );

  // Exact Version provenance: unchanged merged-PR, merge-event, reviewed
  // base/head, retention, source-admission and topology/full-delta proofs.
  const {
    source: provenance,
    pull,
    pullNumber,
    pullIdentity,
  } = await readMergedReleasePull(api, context.provenanceSha, "Version provenance");
  assertVersionProvenancePull(pull);
  const controllerIsReviewedBase = context.controllerSha === pullIdentity.baseSha;
  if (!controllerIsReviewedBase) {
    await assertSourceAncestorOfCurrentMain(
      api,
      context.sourceSha,
      context.controllerSha,
      "release controller",
      "release candidate",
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
    provenance,
    base,
    head,
    pullIdentity,
  );
  invariant(
    limits.supportedProvenanceMergeMethods.includes(mergeMethod),
    `Version provenance ${mergeMethod} is not a true merge commit retaining the reviewed head`,
  );
  const review = mergedSourceReview(pullNumber, context.provenanceSha, pullIdentity);
  const releaseHeadTag = releaseHeadTagName(pullIdentity.headSha);
  const [headChecks, releaseHeadRef, releaseHeadReleaseValue] = await Promise.all([
    paginatedCheckRuns(api, pullIdentity.headSha),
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

  // Descendant topology and content: provider ancestry, intervening PR
  // provenance, retained Version content and an independent merge-tree audit.
  const firstParentMerges = await readDescendantFirstParentMerges(
    api,
    context.provenanceSha,
    context.sourceSha,
  );
  const candidateEntry = firstParentMerges.at(-1);
  invariant(
    candidateEntry?.sha === context.sourceSha &&
      candidateEntry.treeSha === candidate.treeSha &&
      candidateEntry.parents.length === candidate.parents.length &&
      candidateEntry.parents.every((parent, index) => parent === candidate.parents[index]),
    "release candidate commit differs from its descendant ancestry evidence",
  );
  const interveningMerges = [];
  for (const merge of firstParentMerges) {
    interveningMerges.push(await verifyInterveningMergePull(api, merge));
  }
  const versionContent = await verifyVersionContentRetained(api, base, head, candidate);
  const mergeContent = verifyMergeContentAudit(
    await auditMergeContent({
      provenanceSha: context.provenanceSha,
      candidateSha: context.sourceSha,
      squashHeads: Object.fromEntries(
        interveningMerges
          .filter((merge) => merge.parents.length === 1)
          .map((merge) => [merge.sha, merge.headSha]),
      ),
    }),
    provenance,
    firstParentMerges,
    context.sourceSha,
  );

  // Every CI, image and receipt fact is bound to the released candidate only.
  const candidateChecks = await paginatedCheckRuns(api, context.sourceSha);
  const requiredSourceChecks = await verifySuccessfulSourceChecks(
    api,
    candidateChecks,
    [
      ...RELEASE_AUTOMATION_CONTRACT.checks.requiredSource,
      ...RELEASE_AUTOMATION_CONTRACT.checks.fullGreenJobs,
    ],
    context.sourceSha,
  );
  const { workflowRunId, workflowRunAttempt } = requiredSourceChecks[0];
  const fullGreenStatus = await verifyFullGreenStatus(
    api,
    context.sourceSha,
    workflowRunId,
    workflowRunAttempt,
  );
  const fullGreenArtifacts = await verifyFullGreenArtifacts(
    api,
    context.sourceSha,
    workflowRunId,
    workflowRunAttempt,
  );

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

  const releaseHead = {
    name: releaseHeadTag,
    ref: `refs/tags/${releaseHeadTag}`,
    sha: pullIdentity.headSha,
  };
  const result = {
    version: 3,
    admissionMode: "tested-descendant",
    repository: RELEASE_AUTOMATION_CONTRACT.repository,
    sourceSha: context.sourceSha,
    sourceTreeSha: candidate.treeSha,
    sourceParents: candidate.parents,
    controller: {
      sha: context.controllerSha,
      treeSha: controller.treeSha,
      release: controllerRelease,
    },
    pullRequestNumber: pullNumber,
    reviewedHeadSha: pullIdentity.headSha,
    review,
    versionProvenance: {
      sha: context.provenanceSha,
      treeSha: provenance.treeSha,
      parents: provenance.parents,
      pullRequestNumber: pullNumber,
      mergeMethod,
      sourceComposition,
      providerPullCommitCount: pullIdentity.commitCount,
      mergedAt: new Date(pullIdentity.mergedAt).toISOString(),
      reviewedBaseSha: pullIdentity.baseSha,
      reviewedBaseTreeSha: base.treeSha,
      reviewedHeadSha: pullIdentity.headSha,
      reviewedHeadTreeSha: head.treeSha,
      releaseHead,
      releaseHeadRelease,
      review,
      sourceAdmission,
      retainedContent: versionContent,
    },
    descendant: {
      interveningMerges,
      interveningMergesSha256: mergeListSha256(interveningMerges),
      mergeContent,
    },
    requiredSourceChecks,
    fullGreen: {
      workflowRunId,
      workflowRunAttempt,
      status: fullGreenStatus,
      artifacts: fullGreenArtifacts,
    },
  };
  logger.log(
    `Verified Version PR #${pullNumber} provenance ${context.provenanceSha} and fully green ` +
      `descendant ${context.sourceSha} across ${interveningMerges.length} audited merges.`,
  );
  return result;
}
