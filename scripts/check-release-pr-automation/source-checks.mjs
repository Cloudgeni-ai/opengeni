import { verifyHistoricalSourceAdmission } from "../check-source-admission.mjs";
import { assertPositiveInteger, assertString, invariant, record } from "./assertions.mjs";
import { repositoryPath } from "./context.mjs";
import { RELEASE_AUTOMATION_CONTRACT, maximumPages, recordsPerPage } from "./contract.mjs";
import { paginatedCheckRuns } from "./github.mjs";

export function assertGitHubActionsApp(app, label) {
  invariant(
    app?.slug === RELEASE_AUTOMATION_CONTRACT.githubActionsApp.slug &&
      app?.id === RELEASE_AUTOMATION_CONTRACT.githubActionsApp.id,
    `${label} is not owned by the official GitHub Actions app`,
  );
}

export function assertSuccessfulCheck(checks, name, sha) {
  const selected = checks.filter((check) => check?.name === name);
  invariant(selected.length === 1, `${name} is not represented by exactly one check run on ${sha}`);
  const check = selected[0];
  invariant(check?.head_sha === sha, `${name} is bound to another commit`);
  assertGitHubActionsApp(check?.app, name);
  invariant(
    check.status === "completed" && check.conclusion === "success",
    `${name} did not complete successfully`,
  );
  return Object.freeze({
    name,
    appSlug: RELEASE_AUTOMATION_CONTRACT.githubActionsApp.slug,
    appId: RELEASE_AUTOMATION_CONTRACT.githubActionsApp.id,
  });
}

function actionsJobIdentity(check, name, sha) {
  invariant(check?.head_sha === sha, `${name} is bound to another commit`);
  assertGitHubActionsApp(check?.app, name);
  const checkId = assertPositiveInteger(check?.id, `${name} check-run ID`);
  const checkSuiteId = assertPositiveInteger(check?.check_suite?.id, `${name} check-suite ID`);
  const detailsUrl = assertString(check?.details_url, `${name} details URL`);
  const parsedDetailsUrl = new URL(detailsUrl);
  invariant(
    parsedDetailsUrl.origin === RELEASE_AUTOMATION_CONTRACT.serverUrl &&
      parsedDetailsUrl.search === "" &&
      parsedDetailsUrl.hash === "",
    `${name} details URL is not an exact GitHub Actions job URL`,
  );
  const match = parsedDetailsUrl.pathname.match(
    new RegExp(
      `^/${RELEASE_AUTOMATION_CONTRACT.repository}/actions/runs/` +
        `([1-9][0-9]*)/job/([1-9][0-9]*)$`,
    ),
  );
  invariant(match !== null, `${name} details URL is not an exact GitHub Actions job URL`);
  const runId = assertPositiveInteger(match[1], `${name} workflow run ID`);
  const jobId = assertPositiveInteger(match[2], `${name} workflow job ID`);
  invariant(checkId === jobId, `${name} check-run ID differs from its workflow job URL`);
  return { check, checkId, checkSuiteId, detailsUrl, jobId, runId };
}

export async function paginatedWorkflowAttemptJobs(api, runId, runAttempt) {
  const rows = [];
  for (let page = 1; page <= maximumPages; page += 1) {
    const value = await api.get(
      repositoryPath(
        `/actions/runs/${runId}/attempts/${runAttempt}/jobs?per_page=${recordsPerPage}&page=${page}`,
      ),
    );
    invariant(Array.isArray(value?.jobs), "workflow-attempt job listing is invalid");
    rows.push(...value.jobs);
    if (value.jobs.length < recordsPerPage) return rows;
  }
  throw new Error(`workflow-attempt job listing exceeded ${maximumPages * recordsPerPage} records`);
}

export async function verifySuccessfulSourceChecks(
  api,
  checks,
  names,
  sha,
  branch = RELEASE_AUTOMATION_CONTRACT.defaultBranch,
) {
  // GitHub failed-job reruns retain historical check runs under one workflow
  // run/check suite. Bind to that provider-owned run, then require its latest
  // attempt and exact aggregate jobs to be successful instead of trusting a
  // timestamp-selected check or rejecting legitimate retry history outright.
  const identitiesByName = new Map();
  const allIdentities = [];
  for (const name of names) {
    const selected = checks.filter((check) => check?.name === name);
    invariant(selected.length > 0, `${name} check run is missing on ${sha}`);
    const identities = selected.map((check) => actionsJobIdentity(check, name, sha));
    identitiesByName.set(name, identities);
    allIdentities.push(...identities);
  }

  // A main -> production PR may legitimately run the same aggregate check
  // names against the exact source SHA. Treat those provider-owned checks as
  // unrelated evidence: release admission is bound only to the unique CI run
  // triggered by the source commit's push to protected main.
  const observedRunIds = [...new Set(allIdentities.map((identity) => identity.runId))];
  const observedRuns = await Promise.all(
    observedRunIds.map(async (runId) => ({
      runId,
      run: record(
        await api.get(repositoryPath(`/actions/runs/${runId}`)),
        "observed source workflow run",
      ),
    })),
  );
  const authoritativeRuns = observedRuns.filter(
    ({ runId, run }) =>
      run.id === runId &&
      run.event === "push" &&
      run.path === RELEASE_AUTOMATION_CONTRACT.ciWorkflowPath &&
      run.head_branch === branch &&
      run.head_sha === sha &&
      run.repository?.full_name === RELEASE_AUTOMATION_CONTRACT.repository &&
      run.head_repository?.full_name === RELEASE_AUTOMATION_CONTRACT.repository,
  );
  invariant(
    authoritativeRuns.length === 1,
    "required source checks do not identify exactly one push CI workflow run",
  );
  const { runId, run } = authoritativeRuns[0];
  const authoritativeIdentities = allIdentities.filter((identity) => identity.runId === runId);
  const checkSuiteIds = new Set(authoritativeIdentities.map((identity) => identity.checkSuiteId));
  invariant(checkSuiteIds.size === 1, "required source checks do not share one check suite");
  const checkSuiteId = authoritativeIdentities[0].checkSuiteId;
  invariant(run.id === runId, "required source workflow run ID changed");
  invariant(
    run.check_suite_id === checkSuiteId,
    "required source workflow run check-suite identity changed",
  );
  invariant(run.event === "push", "required source workflow run was not triggered by a push");
  invariant(
    run.path === RELEASE_AUTOMATION_CONTRACT.ciWorkflowPath,
    "required source checks did not execute the CI workflow",
  );
  invariant(run.head_branch === branch, "required source workflow branch changed");
  invariant(run.head_sha === sha, "required source workflow run is bound to another commit");
  invariant(
    run.repository?.full_name === RELEASE_AUTOMATION_CONTRACT.repository &&
      run.head_repository?.full_name === RELEASE_AUTOMATION_CONTRACT.repository,
    "required source workflow repository changed",
  );
  invariant(
    run.html_url ===
      `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}` +
        `/actions/runs/${runId}`,
    "required source workflow URL changed",
  );
  const runAttempt = assertPositiveInteger(run.run_attempt, "required source workflow attempt");
  invariant(
    run.status === "completed" && run.conclusion === "success",
    "required source workflow did not complete successfully",
  );

  const jobs = await paginatedWorkflowAttemptJobs(api, runId, runAttempt);
  return names.map((name) => {
    const selectedJobs = jobs.filter((job) => job?.name === name);
    invariant(
      selectedJobs.length === 1,
      `${name} is not represented by exactly one job in the authoritative workflow attempt`,
    );
    const job = selectedJobs[0];
    const jobId = assertPositiveInteger(job?.id, `${name} authoritative workflow job ID`);
    invariant(
      job.status === "completed" && job.conclusion === "success",
      `${name} did not complete successfully in the authoritative workflow attempt`,
    );
    invariant(
      job.html_url ===
        `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}` +
          `/actions/runs/${runId}/job/${jobId}`,
      `${name} authoritative workflow job URL changed`,
    );
    invariant(
      job.check_run_url ===
        `${RELEASE_AUTOMATION_CONTRACT.apiUrl}/repos/${RELEASE_AUTOMATION_CONTRACT.repository}` +
          `/check-runs/${jobId}`,
      `${name} authoritative workflow job check-run URL changed`,
    );
    const latest = identitiesByName.get(name).filter((identity) => identity.jobId === jobId);
    invariant(
      latest.length === 1,
      `${name} authoritative workflow job is not represented by exactly one check run`,
    );
    invariant(
      latest[0].check.status === "completed" && latest[0].check.conclusion === "success",
      `${name} authoritative check run did not complete successfully`,
    );
    return Object.freeze({
      name,
      appSlug: RELEASE_AUTOMATION_CONTRACT.githubActionsApp.slug,
      appId: RELEASE_AUTOMATION_CONTRACT.githubActionsApp.id,
      workflowRunId: runId,
      workflowRunAttempt: runAttempt,
      workflowJobId: jobId,
    });
  });
}

export function assertSuccessfulCheckRun(check, name, sha, externalId) {
  invariant(check !== undefined, `${name} canonical check run is missing on ${sha}`);
  invariant(check?.name === name, `${name} canonical check has another name`);
  invariant(check?.head_sha === sha, `${name} canonical check is bound to another commit`);
  invariant(
    check?.external_id === externalId,
    `${name} canonical check has another idempotency identity`,
  );
  assertGitHubActionsApp(check?.app, `${name} canonical check`);
  invariant(
    check.status === "completed" && check.conclusion === "success",
    `${name} canonical check did not complete successfully`,
  );
  return Object.freeze({
    name,
    appSlug: RELEASE_AUTOMATION_CONTRACT.githubActionsApp.slug,
    appId: RELEASE_AUTOMATION_CONTRACT.githubActionsApp.id,
  });
}

export async function verifyDurableSourceAdmission({
  api,
  checks,
  pull,
  pullNumber,
  baseSha,
  headSha,
  token,
  fetchImpl,
  logger,
}) {
  const matching = checks.filter(
    (check) => check?.name === RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
  );
  const canonicalPrefix =
    `opengeni:release-automation:source-admission-recovery:v2:` +
    `pr:${pullNumber}:head:${headSha}:run:`;
  const canonicalPattern = new RegExp(`^${canonicalPrefix}([1-9][0-9]*):attempt:([1-9][0-9]*)$`);
  const canonical = matching.filter((check) => canonicalPattern.test(check?.external_id ?? ""));
  // One recovery run (one run/attempt identity) may have projected its receipt
  // twice when the provider's listing lagged its own create: an in_progress
  // projection plus the completed one. That run's completed success stands.
  // Different identities, or any non-success conclusion, stay ambiguous.
  invariant(
    new Set(canonical.map((check) => check?.external_id)).size <= 1 &&
      (canonical.length <= 1 ||
        canonical.every(
          (check) => check?.status !== "completed" || check?.conclusion === "success",
        )),
    "canonical recovered source-admission check is not unique",
  );
  if (canonical.length >= 1) {
    const settled = canonical.find((check) => check?.status === "completed") ?? canonical[0];
    const canonicalExternalId = assertString(
      settled?.external_id,
      "canonical recovered source-admission external ID",
    );
    return assertSuccessfulCheckRun(
      settled,
      RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
      headSha,
      canonicalExternalId,
    );
  }
  if (matching.length > 0) {
    return assertSuccessfulCheck(
      checks,
      RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
      headSha,
    );
  }

  // GitHub may discard every check-run projection for a merged head when its
  // source branch is deleted. The retained commit/release and the provider PR
  // objects remain authoritative, so reconstruct the same admission directly
  // instead of making a post-merge release depend on disposable UI state.
  const historical = await verifyHistoricalSourceAdmission({
    number: pullNumber,
    baseSha,
    headSha,
    headRef: assertString(pull?.head?.ref, "historical source-admission head ref"),
    headRepository: assertString(
      pull?.head?.repo?.full_name,
      "historical source-admission head repository",
    ),
    token,
    fetchImpl,
    logger,
  });
  const terminalChecks = await paginatedCheckRuns(api, headSha);
  invariant(
    terminalChecks.every(
      (check) => check?.name !== RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
    ),
    "source-admission check projection changed during historical reconstruction",
  );
  return Object.freeze({
    name: RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
    appSlug: RELEASE_AUTOMATION_CONTRACT.githubActionsApp.slug,
    appId: RELEASE_AUTOMATION_CONTRACT.githubActionsApp.id,
    reconstructed: true,
    manifestSha256: historical.manifestSha256,
  });
}
