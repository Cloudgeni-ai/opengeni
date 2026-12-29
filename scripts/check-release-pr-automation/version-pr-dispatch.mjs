import { verifySourceAdmission } from "../check-source-admission.mjs";
import { assertPositiveInteger, assertString, invariant } from "./assertions.mjs";
import { automationCiContext, repositoryPath, versionPrDispatchContext } from "./context.mjs";
import { RELEASE_AUTOMATION_CONTRACT } from "./contract.mjs";
import { assertRepository, githubClient } from "./github.mjs";
import {
  assertVersionPull,
  convergedVersionHeadSha,
  terminalVersionIdentity,
} from "./version-pull.mjs";

export async function validateVersionPrDispatch(options = {}) {
  const env = options.env ?? process.env;
  const logger = options.logger ?? console;
  const context = versionPrDispatchContext(env);
  const prNumber = assertPositiveInteger(
    options.prNumber ?? env.VERSION_PR_NUMBER,
    "Version PR number",
  );
  const api = githubClient(options.fetchImpl ?? globalThis.fetch, context.token);
  const repository = await api.get(repositoryPath(""));
  assertRepository(repository);
  // changesets/action can finish updating the branch before GitHub's PR
  // projection reflects the new base/head pair. Wait only for otherwise valid
  // projection/topology drift; every identity or ownership mismatch fails fast.
  const headSha = await convergedVersionHeadSha(
    api,
    { prNumber, baseSha: context.sha },
    {
      attempts: options.projectionAttempts,
      delayMs: options.projectionDelayMs,
      sleep: options.projectionSleep,
    },
  );

  await terminalVersionIdentity(api, {
    prNumber,
    baseSha: context.sha,
    headSha,
  });
  await api.post(
    repositoryPath(`/actions/workflows/${RELEASE_AUTOMATION_CONTRACT.ciWorkflowFile}/dispatches`),
    {
      ref: RELEASE_AUTOMATION_CONTRACT.defaultBranch,
      inputs: {
        automation_pr_number: String(prNumber),
        automation_head_sha: headSha,
        automation_base_sha: context.sha,
        source_release_run_id: String(context.runId),
        source_release_run_attempt: String(context.runAttempt),
      },
    },
  );
  logger.log(
    `Dispatched trusted CI for Version PR #${prNumber} at ${headSha} on current main ${context.sha}.`,
  );
  return { prNumber, headSha, baseSha: context.sha };
}

function assertSourceRun(run, context) {
  invariant(run?.id === context.sourceRunId, "source Release run ID changed");
  invariant(run?.run_attempt === context.sourceRunAttempt, "source Release run attempt changed");
  const pushRelease =
    run?.event === "push" && run?.path === RELEASE_AUTOMATION_CONTRACT.releaseWorkflowPath;
  const dispatchedVersion =
    run?.event === "workflow_dispatch" &&
    run?.path === RELEASE_AUTOMATION_CONTRACT.openVersionPrWorkflowPath;
  invariant(pushRelease || dispatchedVersion, "source run is not a trusted Version PR producer");
  invariant(
    (run?.status === "in_progress" && run.conclusion === null) ||
      (run?.status === "completed" && run.conclusion === "success"),
    "source Release run is neither in progress nor successfully completed",
  );
  invariant(
    run?.head_branch === RELEASE_AUTOMATION_CONTRACT.defaultBranch,
    "source Release run branch changed",
  );
  invariant(run?.head_sha === context.baseSha, "source Release run SHA changed");
  invariant(
    run?.repository?.full_name === RELEASE_AUTOMATION_CONTRACT.repository &&
      run?.head_repository?.full_name === RELEASE_AUTOMATION_CONTRACT.repository,
    "source Release run repository changed",
  );
}

export function syntheticSourceAdmissionContext(context, pull) {
  return {
    env: {
      GITHUB_API_URL: RELEASE_AUTOMATION_CONTRACT.apiUrl,
      GITHUB_BASE_REF: RELEASE_AUTOMATION_CONTRACT.defaultBranch,
      GITHUB_EVENT_NAME: "pull_request_target",
      GITHUB_HEAD_REF: assertString(pull?.head?.ref, "pull-request head branch"),
      GITHUB_REF: `refs/heads/${RELEASE_AUTOMATION_CONTRACT.defaultBranch}`,
      GITHUB_REPOSITORY: RELEASE_AUTOMATION_CONTRACT.repository,
      GITHUB_SERVER_URL: RELEASE_AUTOMATION_CONTRACT.serverUrl,
      GITHUB_SHA: context.baseSha,
      GITHUB_TOKEN: context.token,
      GITHUB_WORKFLOW_REF:
        `${RELEASE_AUTOMATION_CONTRACT.repository}/` +
        `${RELEASE_AUTOMATION_CONTRACT.sourceAdmissionWorkflowPath}@refs/heads/` +
        RELEASE_AUTOMATION_CONTRACT.defaultBranch,
      GITHUB_WORKFLOW_SHA: context.baseSha,
      OPENGENI_SOURCE_ADMISSION_ACTION: "verify_immutable_pr_head",
    },
    event: {
      action: "synchronize",
      number: context.prNumber,
      repository: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
      pull_request: {
        number: context.prNumber,
        state: "open",
        base: pull.base,
        head: pull.head,
      },
    },
  };
}

export async function validateVersionPrCiAdmission(options = {}) {
  const env = options.env ?? process.env;
  const logger = options.logger ?? console;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const context = automationCiContext(env, options.inputs);
  const api = githubClient(fetchImpl, context.token);
  const [repository, pull, sourceRun] = await Promise.all([
    api.get(repositoryPath("")),
    api.get(repositoryPath(`/pulls/${context.prNumber}`)),
    api.get(repositoryPath(`/actions/runs/${context.sourceRunId}`)),
  ]);
  assertRepository(repository);
  assertVersionPull(pull, context);
  assertSourceRun(sourceRun, context);

  const sourceContext = syntheticSourceAdmissionContext(context, pull);
  const admission = await verifySourceAdmission({
    ...sourceContext,
    fetchImpl,
    logger,
  });
  invariant(
    admission.workflowSha === context.baseSha,
    "source admission returned another workflow SHA",
  );
  invariant(admission.headSha === context.headSha, "source admission returned another head SHA");
  await terminalVersionIdentity(api, context);
  logger.log(`Automation dispatch admitted Version PR #${context.prNumber} at ${context.headSha}.`);
  return { ...context, admission };
}
