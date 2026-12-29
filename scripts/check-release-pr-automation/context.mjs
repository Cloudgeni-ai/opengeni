import { assertPositiveInteger, assertSha, invariant, requiredEnvironment } from "./assertions.mjs";
import { RELEASE_AUTOMATION_CONTRACT } from "./contract.mjs";

export function baseGithubContext(env, workflowPath, eventName) {
  requiredEnvironment(env, [
    "GITHUB_API_URL",
    "GITHUB_EVENT_NAME",
    "GITHUB_REF",
    "GITHUB_REPOSITORY",
    "GITHUB_SERVER_URL",
    "GITHUB_SHA",
    "GITHUB_TOKEN",
    "GITHUB_WORKFLOW_REF",
    "GITHUB_WORKFLOW_SHA",
  ]);
  invariant(
    env.GITHUB_API_URL === RELEASE_AUTOMATION_CONTRACT.apiUrl,
    "unexpected GitHub API origin",
  );
  invariant(
    env.GITHUB_SERVER_URL === RELEASE_AUTOMATION_CONTRACT.serverUrl,
    "unexpected GitHub server origin",
  );
  invariant(
    env.GITHUB_REPOSITORY === RELEASE_AUTOMATION_CONTRACT.repository,
    "unexpected repository",
  );
  invariant(env.GITHUB_EVENT_NAME === eventName, "unexpected workflow event");
  invariant(
    env.GITHUB_REF === `refs/heads/${RELEASE_AUTOMATION_CONTRACT.defaultBranch}`,
    "workflow is not running on the default branch ref",
  );
  invariant(
    env.GITHUB_WORKFLOW_REF ===
      `${RELEASE_AUTOMATION_CONTRACT.repository}/${workflowPath}@refs/heads/${RELEASE_AUTOMATION_CONTRACT.defaultBranch}`,
    "workflow source is not the trusted default branch",
  );
  const sha = assertSha(env.GITHUB_SHA, "GITHUB_SHA");
  invariant(
    assertSha(env.GITHUB_WORKFLOW_SHA, "GITHUB_WORKFLOW_SHA") === sha,
    "workflow source SHA differs from its event SHA",
  );
  return { sha, token: env.GITHUB_TOKEN };
}

function releasePushContext(env) {
  const context = baseGithubContext(env, RELEASE_AUTOMATION_CONTRACT.releaseWorkflowPath, "push");
  requiredEnvironment(env, ["GITHUB_RUN_ATTEMPT", "GITHUB_RUN_ID"]);
  return {
    ...context,
    runAttempt: assertPositiveInteger(env.GITHUB_RUN_ATTEMPT, "GITHUB_RUN_ATTEMPT"),
    runId: assertPositiveInteger(env.GITHUB_RUN_ID, "GITHUB_RUN_ID"),
  };
}

export function versionPrDispatchContext(env) {
  if (env.GITHUB_EVENT_NAME === "push") return releasePushContext(env);
  const context = baseGithubContext(
    env,
    RELEASE_AUTOMATION_CONTRACT.openVersionPrWorkflowPath,
    "workflow_dispatch",
  );
  requiredEnvironment(env, ["GITHUB_RUN_ATTEMPT", "GITHUB_RUN_ID"]);
  return {
    ...context,
    runAttempt: assertPositiveInteger(env.GITHUB_RUN_ATTEMPT, "GITHUB_RUN_ATTEMPT"),
    runId: assertPositiveInteger(env.GITHUB_RUN_ID, "GITHUB_RUN_ID"),
  };
}

function automationInputs(env, suppliedInputs) {
  const values = suppliedInputs ?? {
    prNumber: env.AUTOMATION_PR_NUMBER,
    headSha: env.AUTOMATION_HEAD_SHA,
    baseSha: env.AUTOMATION_BASE_SHA,
    sourceRunId: env.AUTOMATION_SOURCE_RUN_ID,
    sourceRunAttempt: env.AUTOMATION_SOURCE_RUN_ATTEMPT,
  };
  const inputs = {
    prNumber: assertPositiveInteger(values.prNumber, "automation PR number"),
    headSha: assertSha(values.headSha, "automation head SHA"),
    baseSha: assertSha(values.baseSha, "automation base SHA"),
    sourceRunId: assertPositiveInteger(values.sourceRunId, "source Release run ID"),
    sourceRunAttempt: assertPositiveInteger(values.sourceRunAttempt, "source Release run attempt"),
  };
  invariant(inputs.headSha !== inputs.baseSha, "automation head SHA equals its base SHA");
  return inputs;
}

export function automationCiContext(env, suppliedInputs) {
  const context = baseGithubContext(
    env,
    RELEASE_AUTOMATION_CONTRACT.ciWorkflowPath,
    "workflow_dispatch",
  );
  requiredEnvironment(env, ["GITHUB_RUN_ID"]);
  const inputs = automationInputs(env, suppliedInputs);
  invariant(context.sha === inputs.baseSha, "CI workflow SHA differs from the admitted base SHA");
  return {
    ...context,
    ...inputs,
    workflowRunId: assertPositiveInteger(env.GITHUB_RUN_ID, "CI run ID"),
  };
}

export function repositoryPath(path) {
  return `/repos/${RELEASE_AUTOMATION_CONTRACT.repository}${path}`;
}

export function repositoryApiUrl(path) {
  return `${RELEASE_AUTOMATION_CONTRACT.apiUrl}${repositoryPath(path)}`;
}
