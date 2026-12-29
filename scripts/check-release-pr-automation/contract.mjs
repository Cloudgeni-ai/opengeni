const releaseApprovers = Object.freeze([
  Object.freeze({
    login: "jorgensandhaug",
    id: 55702375,
    type: "User",
  }),
  Object.freeze({
    login: "davletd",
    id: 2204825,
    type: "User",
  }),
]);

export const RELEASE_AUTOMATION_CONTRACT = Object.freeze({
  apiUrl: "https://api.github.com",
  serverUrl: "https://github.com",
  repository: "Cloudgeni-ai/opengeni",
  owner: "Cloudgeni-ai",
  defaultBranch: "main",
  // Urgent app fixes merge reviewed hotfix/* PRs into this protected source
  // pointer and ship through the hotfix candidate lane.
  productionBranch: "production",
  hotfixHeadPrefix: "hotfix/",
  versionBranch: "changeset-release/main",
  releaseWorkflowPath: ".github/workflows/release.yml",
  openVersionPrWorkflowPath: ".github/workflows/open-version-pr.yml",
  ciWorkflowPath: ".github/workflows/ci.yml",
  ciWorkflowFile: "ci.yml",
  sealWorkflowPath: ".github/workflows/seal-release-head.yml",
  retainControllerWorkflowPath: ".github/workflows/retain-release-controller.yml",
  sourceAdmissionWorkflowPath: ".github/workflows/source-admission.yml",
  releaseHeadTagPrefix: "opengeni-release-head-",
  releaseHeadReleaseNamePrefix: "Retained OpenGeni release head ",
  versionAuthor: Object.freeze({
    login: "github-actions[bot]",
    id: 41898282,
    type: "Bot",
  }),
  releaseApprovers,
  // Retained for fixture and downstream compatibility; authorization uses
  // releaseApprovers and never assumes this primary entry is the only one.
  releaseApprover: releaseApprovers[0],
  githubActionsApp: Object.freeze({
    slug: "github-actions",
    id: 15368,
  }),
  checks: Object.freeze({
    sourceAdmission: "Current-base source admission",
    automationCi: "Automation PR CI",
    releaseHeadRetention: "Release-head retention",
    requiredSource: Object.freeze([
      "Typecheck and unit tests",
      "Deployment artifacts",
      "Workload image builds",
    ]),
    // CI bakes images only on main and batch pushes, so a production push
    // (a hotfix merge) skips "Workload image builds". The hotfix candidate
    // build makes and verifies its own images.
    hotfixRequiredSource: Object.freeze(["Typecheck and unit tests", "Deployment artifacts"]),
    // A tested-descendant release additionally binds the push run's landed
    // merge-tree audit and full-green publication jobs to the released tip.
    fullGreenJobs: Object.freeze(["Verify landed merge content", "Publish fully green main SHA"]),
    fullGreenStatus: "Full CI",
    // Exact-head Version PR CI: the ci.yml workflow_dispatch run executes on
    // main at the Version base and checks out the Version head.
    automationCiAdmissionJob: "Admit automation Version PR",
    automationCiReportJob: "Report exact-head automation CI",
    automationCiReportStep: "Complete exact-head automation CI check",
  }),
  // Tested-descendant admission: a Version provenance merge plus a later fully
  // green first-parent main tip that contains it. Bounds fail closed rather than
  // truncating evidence; choose a nearer green tip or cut a new Version instead.
  descendant: Object.freeze({
    maximumInterveningMerges: 100,
    maximumComparedCommits: 2000,
    fullGreenArtifactPrefix: "full-green-main-",
    canaryImageArtifactPrefix: "canary-images-",
    supportedProvenanceMergeMethods: Object.freeze([
      "merge",
      "provider-verified-moving-main-merge",
    ]),
  }),
  // Version-head release: the exact bot Version PR head released from the
  // two-parent merge commit that landed it. Bounds fail closed.
  versionHead: Object.freeze({
    mergeMethod: "merge-version-head",
    maximumAutomationCiRuns: 10,
    maximumReportLogBytes: 1_000_000,
  }),
});

export const shaPattern = /^[0-9a-f]{40}$/;

export const positiveIntegerPattern = /^[1-9][0-9]*$/;

export const allowedReleaseTreeBlobModes = new Set(["100644", "100755", "120000"]);

export const retryableVersionProjectionErrors = new Set([
  "Version PR base SHA changed",
  "Version PR head SHA changed",
]);

export const maximumPages = 30;

export const recordsPerPage = 100;
