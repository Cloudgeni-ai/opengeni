import { appendFileSync } from "node:fs";
import {
  recoverReleaseHeadEvidence,
  retainCurrentMainControllerEvidence,
  sealReleaseHeadEvidence,
} from "./check-release-pr-automation/release-head-seal.mjs";
import { admitReleaseCandidateSource } from "./check-release-pr-automation/source-admission.mjs";
import {
  beginVersionPrChecks,
  completeVersionPrChecks,
} from "./check-release-pr-automation/version-pr-checks.mjs";
import {
  validateVersionPrCiAdmission,
  validateVersionPrDispatch,
} from "./check-release-pr-automation/version-pr-dispatch.mjs";

export { RELEASE_AUTOMATION_CONTRACT } from "./check-release-pr-automation/contract.mjs";
export { auditDescendantMergeContent } from "./check-release-pr-automation/descendant-release.mjs";
export {
  recoverReleaseHeadEvidence,
  sealReleaseHeadEvidence,
  retainCurrentMainControllerEvidence,
} from "./check-release-pr-automation/release-head-seal.mjs";
export * from "./check-release-pr-automation/source-admission.mjs";
export { automationCiReportBinding } from "./check-release-pr-automation/version-head-release.mjs";
export {
  beginVersionPrChecks,
  completeVersionPrChecks,
} from "./check-release-pr-automation/version-pr-checks.mjs";
export {
  validateVersionPrDispatch,
  validateVersionPrCiAdmission,
} from "./check-release-pr-automation/version-pr-dispatch.mjs";

function writeOutputs(values, env) {
  const path = env.GITHUB_OUTPUT;
  if (!path) return;
  for (const [name, value] of Object.entries(values)) appendFileSync(path, `${name}=${value}\n`);
}

async function runCommand(env = process.env) {
  const command = process.argv[2];
  if (command === "dispatch-version-ci") {
    const result = await validateVersionPrDispatch({ env });
    writeOutputs(
      {
        automation_pr_number: result.prNumber,
        automation_head_sha: result.headSha,
        automation_base_sha: result.baseSha,
      },
      env,
    );
    return;
  }
  if (command === "begin-version-checks") {
    await beginVersionPrChecks({ env });
    return;
  }
  if (command === "admit-version-ci") {
    const result = await validateVersionPrCiAdmission({ env });
    writeOutputs(
      {
        automation_pr_number: result.prNumber,
        automation_head_sha: result.headSha,
        automation_base_sha: result.baseSha,
        automation_head_tree: result.admission.headTreeSha,
      },
      env,
    );
    return;
  }
  if (command === "complete-version-check") {
    await completeVersionPrChecks({ env });
    return;
  }
  if (command === "seal-release-head") {
    const result = await sealReleaseHeadEvidence({ env });
    writeOutputs(
      {
        release_head_pr_number: result.prNumber,
        release_head_sha: result.headSha,
        release_head_ref: result.releaseHead.ref,
      },
      env,
    );
    return;
  }
  if (command === "recover-release-head") {
    const result = await recoverReleaseHeadEvidence({ env });
    writeOutputs(
      {
        release_head_pr_number: result.prNumber,
        release_head_sha: result.headSha,
        release_head_ref: result.releaseHead.ref,
        release_head_merged_source_sha: result.sourceSha,
      },
      env,
    );
    return;
  }
  if (command === "retain-release-controller") {
    const result = await retainCurrentMainControllerEvidence({ env });
    writeOutputs(
      {
        release_controller_sha: result.controllerSha,
        release_controller_ref: result.releaseHead.ref,
      },
      env,
    );
    return;
  }
  if (command === "verify-approved-merge") {
    const { provenance: result } = await admitReleaseCandidateSource({ env });
    writeOutputs(
      {
        approved_pr_number: result.pullRequestNumber,
        approved_pr_head_sha: result.reviewedHeadSha,
        approved_review_id: result.review.id,
        release_source_sha: result.sourceSha,
        version_provenance_sha: result.versionProvenance?.sha ?? result.sourceSha,
        release_admission_mode: result.admissionMode ?? "exact-source",
      },
      env,
    );
    return;
  }
  throw new Error(`unknown release automation command: ${command ?? "(missing)"}`);
}

if (import.meta.main) {
  runCommand().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
