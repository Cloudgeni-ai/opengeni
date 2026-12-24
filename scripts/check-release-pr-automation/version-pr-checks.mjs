import { assertPositiveInteger, canonicalSha256, invariant, record } from "./assertions.mjs";
import { automationCiContext, repositoryPath } from "./context.mjs";
import { RELEASE_AUTOMATION_CONTRACT, maximumPages, recordsPerPage } from "./contract.mjs";
import { githubClient } from "./github.mjs";
import { ensureReleaseHeadRef, ensureReleaseHeadRelease } from "./release-head-refs.mjs";
import { assertGitHubActionsApp } from "./source-checks.mjs";
import { terminalCompletableVersionIdentity, terminalVersionIdentity } from "./version-pull.mjs";

export function checkIdentity(kind, context) {
  invariant(
    kind === "source-admission" ||
      kind === "source-admission-recovery" ||
      kind === "automation-ci" ||
      kind === "release-head-retention",
    "check kind is invalid",
  );
  const name =
    kind === "source-admission" || kind === "source-admission-recovery"
      ? RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission
      : kind === "automation-ci"
        ? RELEASE_AUTOMATION_CONTRACT.checks.automationCi
        : RELEASE_AUTOMATION_CONTRACT.checks.releaseHeadRetention;
  const retentionIdentity =
    kind === "release-head-retention"
      ? `:release-sha256:${canonicalSha256(
          record(context.releaseHeadRelease, "release head immutable release check identity"),
        )}`
      : "";
  if (kind === "source-admission-recovery") {
    const workflowRunId = assertPositiveInteger(
      context.workflowRunId,
      "source-admission recovery workflow run ID",
    );
    const workflowRunAttempt = assertPositiveInteger(
      context.workflowRunAttempt,
      "source-admission recovery workflow run attempt",
    );
    return {
      name,
      exclusive: false,
      externalId:
        `opengeni:release-automation:source-admission-recovery:v2:` +
        `pr:${context.prNumber}:head:${context.headSha}:` +
        `run:${workflowRunId}:attempt:${workflowRunAttempt}`,
      migrationExternalIds: [
        `opengeni:release-automation:source-admission:v1:` +
          `pr:${context.prNumber}:head:${context.headSha}`,
      ],
      migrationExternalIdPatterns: [
        new RegExp(
          `^opengeni:release-automation:source-admission-recovery:v2:` +
            `pr:${context.prNumber}:head:${context.headSha}:` +
            `run:[1-9][0-9]*:attempt:[1-9][0-9]*$`,
        ),
      ],
    };
  }
  return {
    name,
    exclusive: kind === "release-head-retention",
    externalId:
      `opengeni:release-automation:${kind}:${kind === "release-head-retention" ? "v2" : "v1"}:` +
      `pr:${context.prNumber}:head:${context.headSha}${retentionIdentity}`,
  };
}

export async function findCheckRun(api, context, identity) {
  const canonicalMatches = [];
  const migrationMatches = [];
  const migrationExternalIds = new Set(identity.migrationExternalIds ?? []);
  const acceptedExternalIdPatterns = identity.migrationExternalIdPatterns ?? [];
  for (let page = 1; page <= maximumPages; page += 1) {
    const response = record(
      await api.get(
        repositoryPath(
          `/commits/${context.headSha}/check-runs?check_name=${encodeURIComponent(identity.name)}` +
            `&filter=all&per_page=${recordsPerPage}&page=${page}`,
        ),
      ),
      "check-run listing",
    );
    invariant(Array.isArray(response.check_runs), "check-run records are missing");
    for (const check of response.check_runs) {
      const externalId = check?.external_id;
      const canonical =
        externalId === identity.externalId ||
        acceptedExternalIdPatterns.some((pattern) => pattern.test(externalId ?? ""));
      const migration = migrationExternalIds.has(externalId);
      if (!canonical && !migration) {
        if (!identity.exclusive) continue;
        invariant(
          check?.head_sha === context.headSha,
          "conflicting check run is bound to another head",
        );
        assertGitHubActionsApp(check?.app, "conflicting check run");
        throw new Error("existing check run conflicts with the exact idempotency identity");
      }
      invariant(check?.head_sha === context.headSha, "existing check run is bound to another head");
      assertGitHubActionsApp(check?.app, "existing check run");
      invariant(
        Number.isSafeInteger(check?.id) && check.id > 0,
        "existing check-run ID is invalid",
      );
      (canonical ? canonicalMatches : migrationMatches).push(check);
    }
    if (response.check_runs.length < recordsPerPage) break;
    invariant(page < maximumPages, "check-run listing exceeded its page limit");
  }
  if (canonicalMatches.length > 1) {
    const suiteIds = new Set(canonicalMatches.map((check) => check?.check_suite?.id));
    invariant(
      identity.exclusive &&
        suiteIds.size === 1 &&
        Number.isSafeInteger(canonicalMatches[0]?.check_suite?.id) &&
        canonicalMatches.every(
          (check) => check?.status === "completed" && check?.conclusion === "success",
        ),
      "multiple check runs share the idempotency marker",
    );
  }
  if (canonicalMatches.length >= 1) return canonicalMatches[0];
  return migrationMatches.length === 1 ? migrationMatches[0] : undefined;
}

// `known` is a check this process already created or updated. GitHub's check-run
// listing can lag its own create, so re-listing right after a POST can miss it
// and POST a duplicate with the same idempotency identity.
export async function upsertCheckRun(api, context, kind, state, now, known) {
  const identity = checkIdentity(kind, context);
  const existing =
    Number.isSafeInteger(known?.id) && known.id > 0
      ? known
      : await findCheckRun(api, context, identity);
  const detailsUrl =
    `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}` +
    `/actions/runs/${context.workflowRunId}`;
  const completed = state.status === "completed";
  const body = {
    name: identity.name,
    head_sha: context.headSha,
    status: state.status,
    external_id: identity.externalId,
    details_url: detailsUrl,
    ...(completed
      ? {
          conclusion: state.conclusion,
          completed_at: now().toISOString(),
        }
      : { started_at: now().toISOString() }),
    output: {
      title: state.title,
      summary: state.summary,
    },
  };
  if (existing)
    return api.patch(repositoryPath(`/check-runs/${existing.id}`), {
      ...body,
      head_sha: undefined,
    });
  return api.post(repositoryPath("/check-runs"), body);
}

export async function beginVersionPrChecks(options = {}) {
  const env = options.env ?? process.env;
  const context = automationCiContext(env, options.inputs);
  const api = githubClient(options.fetchImpl ?? globalThis.fetch, context.token);
  await terminalVersionIdentity(api, context);
  const retain = async (sha) => {
    const ref = await ensureReleaseHeadRef(api, sha);
    const release = await ensureReleaseHeadRelease(api, sha);
    return { ref, release };
  };
  const retainedHead = await retain(context.headSha);
  const retainedController = await retain(context.baseSha);
  const releaseHead = retainedHead.ref;
  const releaseHeadRelease = retainedHead.release;
  await terminalVersionIdentity(api, context);
  const now = options.now ?? (() => new Date());
  await upsertCheckRun(
    api,
    { ...context, releaseHeadRelease },
    "release-head-retention",
    {
      status: "completed",
      conclusion: "success",
      title: "Release head retained immutably",
      summary:
        `Version PR #${context.prNumber} exact head ${context.headSha} is retained at ` +
        `${releaseHead.ref} by immutable prerelease ${releaseHeadRelease.id}.`,
    },
    now,
  );
  await upsertCheckRun(
    api,
    context,
    "source-admission",
    {
      status: "in_progress",
      title: "Validating trusted automation source",
      summary: `Validating Version PR #${context.prNumber} at exact head ${context.headSha}.`,
    },
    now,
  );
  await upsertCheckRun(
    api,
    context,
    "automation-ci",
    {
      status: "in_progress",
      title: "Running exact-head automation CI",
      summary: `CI is running for Version PR #${context.prNumber} at exact head ${context.headSha}.`,
    },
    now,
  );
  return {
    ...context,
    releaseHead,
    releaseHeadRelease,
    releaseController: retainedController.ref,
    releaseControllerRelease: retainedController.release,
  };
}

export async function completeVersionPrChecks(options = {}) {
  const env = options.env ?? process.env;
  const context = automationCiContext(env, options.inputs);
  const kind = options.kind ?? env.AUTOMATION_CHECK_KIND;
  const requestedConclusion = options.conclusion ?? env.AUTOMATION_CHECK_CONCLUSION;
  invariant(
    requestedConclusion === "success" || requestedConclusion === "failure",
    "check conclusion is invalid",
  );
  const api = githubClient(options.fetchImpl ?? globalThis.fetch, context.token);
  let conclusion = requestedConclusion;
  let terminalError;
  if (conclusion === "success") {
    try {
      await terminalCompletableVersionIdentity(api, context);
    } catch (error) {
      conclusion = "failure";
      terminalError = error;
    }
  }
  const label = kind === "source-admission" ? "Source admission" : "Automation CI";
  await upsertCheckRun(
    api,
    context,
    kind,
    {
      status: "completed",
      conclusion,
      title: `${label} ${conclusion === "success" ? "passed" : "failed"}`,
      summary:
        `${label} ${conclusion === "success" ? "passed" : "failed"} for Version PR ` +
        `#${context.prNumber} at exact head ${context.headSha}.`,
    },
    options.now ?? (() => new Date()),
  );
  if (terminalError) throw terminalError;
  return { ...context, kind, conclusion };
}
