import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  RELEASE_AUTOMATION_CONTRACT,
  beginVersionPrChecks,
  completeVersionPrChecks,
  recoverReleaseHeadEvidence,
  retainCurrentMainControllerEvidence,
  sealReleaseHeadEvidence,
  validateVersionPrCiAdmission,
  validateVersionPrDispatch,
  admitReleaseCandidateSource,
  verifyApprovedMerge,
  verifyCandidateSourceReadiness,
  automationCiReportBinding,
} from "./check-release-pr-automation.mjs";

const root = join(import.meta.dir, "..");
const releaseWorkflowPath = join(root, RELEASE_AUTOMATION_CONTRACT.releaseWorkflowPath);
const ciWorkflowPath = join(root, RELEASE_AUTOMATION_CONTRACT.ciWorkflowPath);
const sealWorkflowPath = join(root, RELEASE_AUTOMATION_CONTRACT.sealWorkflowPath);
const retainControllerWorkflowPath = join(
  root,
  RELEASE_AUTOMATION_CONTRACT.retainControllerWorkflowPath,
);
const releaseSourceAdmissionPath = join(root, ".github/workflows/release-source-admission.yml");
const releasePublicationAdmissionPath = join(
  root,
  ".github/workflows/release-publication-admission.yml",
);
const releaseAutomationPath = join(root, "scripts/check-release-pr-automation.mjs");
const sourceAdmissionHelperPath = join(root, "scripts/check-source-admission.mjs");

/**
 * ci.yml calls its E2E and browser lanes as reusable workflows that PR CI
 * shares. For the contracts below, view each such call as the job it runs:
 * the called job with the caller's needs/if and its `inputs.*` replaced by the
 * caller's `with` expressions, so the effective ci.yml job is still checked.
 */
const INLINED_REUSABLE_CI_JOBS = ["e2e-shards", "browser-acceptance"] as const;
function inlineReusableJobs(workflow: any): any {
  for (const name of INLINED_REUSABLE_CI_JOBS) {
    const caller = workflow.jobs[name];
    const called = Bun.YAML.parse(
      readFileSync(join(root, String(caller.uses).replace(/^\.\//, "")), "utf8"),
    ) as any;
    expect(Object.keys(called.jobs)).toEqual([name]);
    let text = JSON.stringify(called.jobs[name]);
    for (const [input, value] of Object.entries(caller.with as Record<string, string>)) {
      const expression = /^\$\{\{ (.*) \}\}$/.exec(value)?.[1];
      text = text.replaceAll(`\${{ inputs.${input} }}`, value);
      if (expression) text = text.replaceAll(`inputs.${input}`, expression);
    }
    for (const input of Object.keys(called.on.workflow_call.inputs))
      expect(text).not.toMatch(new RegExp(`\\binputs\\.${input}\\b`));
    workflow.jobs[name] = {
      ...JSON.parse(text),
      needs: caller.needs,
      if: caller.if,
      uses: caller.uses,
      with: caller.with,
    };
  }
  return workflow;
}
const baseSha = "b".repeat(40);
const headSha = "c".repeat(40);
const mergeSha = "d".repeat(40);
const controllerSha = baseSha;
const currentMainSha = "9".repeat(40);
const baseTreeSha = "e".repeat(40);
const headTreeSha = "f".repeat(40);
const movingMainParentSha = "01".repeat(20);
const movingMainParentTreeSha = "23".repeat(20);
const movingMainSourceTreeSha = "45".repeat(20);
const movingMainOnlyBlobSha = "67".repeat(20);
const staleEventBaseSha = "8".repeat(40);
const staleMergeBaseSha = "7".repeat(40);
const staleEventBaseTreeSha = "6".repeat(40);
const staleMergeBaseTreeSha = "5".repeat(40);
const rebasedFirstSha = "a".repeat(40);
const pullNumber = 88;
const runId = 123456;
const runAttempt = 2;
const recoveryRunId = 790;
const recoveryRunAttempt = 3;
const releaseHeadReleaseId = 7654321;
const sourceCiRunId = 654321;
const sourceCiRunAttempt = 1;
const sourceCiCheckSuiteId = 876543;

function recoveredSourceAdmissionExternalId(
  workflowRunId = recoveryRunId,
  workflowRunAttempt = recoveryRunAttempt,
) {
  return (
    `opengeni:release-automation:source-admission-recovery:v2:` +
    `pr:${pullNumber}:head:${headSha}:run:${workflowRunId}:attempt:${workflowRunAttempt}`
  );
}

type RequestRecord = {
  method: string;
  path: string;
  query: URLSearchParams;
  body?: Record<string, any>;
};

function repository() {
  return {
    full_name: RELEASE_AUTOMATION_CONTRACT.repository,
    owner: { login: RELEASE_AUTOMATION_CONTRACT.owner, type: "Organization" },
    default_branch: RELEASE_AUTOMATION_CONTRACT.defaultBranch,
    archived: false,
    disabled: false,
    private: false,
  };
}

function releaseHeadRelease(sha = headSha) {
  const tagName = `${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${sha}`;
  return {
    id: releaseHeadReleaseId,
    tag_name: tagName,
    // GitHub documents target_commitish as unused when the tag already exists.
    // Keep the provider's default-branch projection here so no proof can
    // accidentally treat this cosmetic field as the retained commit identity.
    target_commitish: "main",
    name: `${RELEASE_AUTOMATION_CONTRACT.releaseHeadReleaseNamePrefix}${sha}`,
    draft: false,
    prerelease: true,
    immutable: true,
    published_at: "2026-07-27T02:00:00.000Z",
    author: RELEASE_AUTOMATION_CONTRACT.versionAuthor,
    html_url:
      `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}` +
      `/releases/tag/${tagName}`,
  };
}

function sourceCiCheck(name: string, index: number, overrides: Record<string, unknown> = {}) {
  const jobId = Number(overrides.id ?? 7000 + index);
  return {
    id: jobId,
    name,
    head_sha: mergeSha,
    status: "completed",
    conclusion: "success",
    external_id: `source-ci-${jobId}`,
    details_url:
      `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}` +
      `/actions/runs/${sourceCiRunId}/job/${jobId}`,
    check_suite: { id: sourceCiCheckSuiteId },
    app: RELEASE_AUTOMATION_CONTRACT.githubActionsApp,
    ...overrides,
  };
}

function sourceCiJob(name: string, index: number, overrides: Record<string, unknown> = {}) {
  const jobId = Number(overrides.id ?? 7000 + index);
  return {
    id: jobId,
    name,
    status: "completed",
    conclusion: "success",
    html_url:
      `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}` +
      `/actions/runs/${sourceCiRunId}/job/${jobId}`,
    check_run_url:
      `${RELEASE_AUTOMATION_CONTRACT.apiUrl}/repos/${RELEASE_AUTOMATION_CONTRACT.repository}` +
      `/check-runs/${jobId}`,
    ...overrides,
  };
}

function mainRef(sha = baseSha) {
  return { ref: "refs/heads/main", object: { type: "commit", sha } };
}

function versionPull(
  overrides: {
    author?: Record<string, unknown>;
    base?: string;
    head?: string;
    headRepository?: string;
  } = {},
) {
  return {
    number: pullNumber,
    state: "open",
    merged: false,
    draft: false,
    user: overrides.author ?? RELEASE_AUTOMATION_CONTRACT.versionAuthor,
    base: {
      ref: "main",
      sha: overrides.base ?? baseSha,
      repo: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
    },
    head: {
      ref: "changeset-release/main",
      sha: overrides.head ?? headSha,
      repo: {
        full_name: overrides.headRepository ?? RELEASE_AUTOMATION_CONTRACT.repository,
      },
    },
    commits: 1,
    changed_files: 1,
  };
}

function mergedVersionPull(overrides: { merge?: string } = {}) {
  return {
    ...versionPull(),
    state: "closed",
    merged: true,
    merge_commit_sha: overrides.merge ?? mergeSha,
    merged_at: "2026-08-09T06:08:35Z",
  };
}

function releasePushEnv(overrides: Record<string, string> = {}) {
  return {
    GITHUB_API_URL: RELEASE_AUTOMATION_CONTRACT.apiUrl,
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REPOSITORY: RELEASE_AUTOMATION_CONTRACT.repository,
    GITHUB_RUN_ATTEMPT: String(runAttempt),
    GITHUB_RUN_ID: String(runId),
    GITHUB_SERVER_URL: RELEASE_AUTOMATION_CONTRACT.serverUrl,
    GITHUB_SHA: baseSha,
    GITHUB_TOKEN: "fixture-token",
    GITHUB_WORKFLOW_REF:
      `${RELEASE_AUTOMATION_CONTRACT.repository}/` +
      `${RELEASE_AUTOMATION_CONTRACT.releaseWorkflowPath}@refs/heads/main`,
    GITHUB_WORKFLOW_SHA: baseSha,
    VERSION_PR_NUMBER: String(pullNumber),
    ...overrides,
  };
}

function openVersionPrEnv(overrides: Record<string, string> = {}) {
  return releasePushEnv({
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_WORKFLOW_REF:
      `${RELEASE_AUTOMATION_CONTRACT.repository}/` +
      `${RELEASE_AUTOMATION_CONTRACT.openVersionPrWorkflowPath}@refs/heads/main`,
    ...overrides,
  });
}

function automationCiEnv(overrides: Record<string, string> = {}) {
  return {
    GITHUB_API_URL: RELEASE_AUTOMATION_CONTRACT.apiUrl,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REPOSITORY: RELEASE_AUTOMATION_CONTRACT.repository,
    GITHUB_RUN_ID: "987654",
    GITHUB_SERVER_URL: RELEASE_AUTOMATION_CONTRACT.serverUrl,
    GITHUB_SHA: baseSha,
    GITHUB_TOKEN: "fixture-token",
    GITHUB_WORKFLOW_REF:
      `${RELEASE_AUTOMATION_CONTRACT.repository}/` +
      `${RELEASE_AUTOMATION_CONTRACT.ciWorkflowPath}@refs/heads/main`,
    GITHUB_WORKFLOW_SHA: baseSha,
    AUTOMATION_PR_NUMBER: String(pullNumber),
    AUTOMATION_HEAD_SHA: headSha,
    AUTOMATION_BASE_SHA: baseSha,
    AUTOMATION_SOURCE_RUN_ID: String(runId),
    AUTOMATION_SOURCE_RUN_ATTEMPT: String(runAttempt),
    ...overrides,
  };
}

function response(value: unknown, status = 200) {
  if (status === 204) return new Response(null, { status });
  return Response.json(value, { status });
}

function dispatchFixture(
  options: {
    author?: Record<string, unknown>;
    headRepository?: string;
    mainSha?: string;
    pullBases?: string[];
    pullHeads?: string[];
    stalePullReads?: number;
  } = {},
) {
  const requests: RequestRecord[] = [];
  let pullReads = 0;
  let projectedHead = headSha;
  async function fetchImpl(input: string | URL | Request, init?: RequestInit) {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, path: url.pathname, query: url.searchParams, body });
    const prefix = `/repos/${RELEASE_AUTOMATION_CONTRACT.repository}`;
    if (method === "GET" && url.pathname === prefix) return response(repository());
    if (method === "GET" && url.pathname === `${prefix}/git/ref/heads/main`)
      return response(mainRef(options.mainSha));
    if (method === "GET" && url.pathname === `${prefix}/pulls/${pullNumber}`) {
      const readIndex = pullReads;
      pullReads += 1;
      const pullBases = options.pullBases;
      const base = pullBases
        ? pullBases[Math.min(readIndex, pullBases.length - 1)]
        : pullReads <= (options.stalePullReads ?? 0)
          ? "a".repeat(40)
          : baseSha;
      const pullHeads = options.pullHeads ?? [headSha];
      projectedHead = pullHeads[Math.min(readIndex, pullHeads.length - 1)];
      return response(
        versionPull({
          author: options.author,
          base,
          head: projectedHead,
          headRepository: options.headRepository,
        }),
      );
    }
    if (method === "GET" && url.pathname === `${prefix}/git/ref/heads/changeset-release/main`)
      return response({
        ref: "refs/heads/changeset-release/main",
        object: { type: "commit", sha: projectedHead },
      });
    if (method === "GET" && url.pathname === `${prefix}/git/commits/${projectedHead}`)
      return response({
        sha: projectedHead,
        parents: [{ sha: projectedHead === headSha ? baseSha : "7".repeat(40) }],
      });
    if (method === "POST" && url.pathname === `${prefix}/actions/workflows/ci.yml/dispatches`)
      return response(null, 204);
    return response({ message: `unexpected ${method} ${url.pathname}` }, 404);
  }
  return { fetchImpl, requests };
}

describe("Version PR dispatch identity", () => {
  test("dispatches trusted main CI for an exact github-actions[bot] Version PR", async () => {
    const fixture = dispatchFixture();
    const result = await validateVersionPrDispatch({
      env: releasePushEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
    });
    expect(result).toEqual({ prNumber: pullNumber, headSha, baseSha });
    const dispatch = fixture.requests.find((request) => request.method === "POST");
    expect(dispatch?.body).toEqual({
      ref: "main",
      inputs: {
        automation_pr_number: String(pullNumber),
        automation_head_sha: headSha,
        automation_base_sha: baseSha,
        source_release_run_id: String(runId),
        source_release_run_attempt: String(runAttempt),
      },
    });
  });

  test("dispatches trusted main CI from the manual Open Version PR workflow", async () => {
    const fixture = dispatchFixture();
    const result = await validateVersionPrDispatch({
      env: openVersionPrEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
    });
    expect(result).toEqual({ prNumber: pullNumber, headSha, baseSha });
    const dispatch = fixture.requests.find((request) => request.method === "POST");
    expect(dispatch?.body).toEqual({
      ref: "main",
      inputs: {
        automation_pr_number: String(pullNumber),
        automation_head_sha: headSha,
        automation_base_sha: baseSha,
        source_release_run_id: String(runId),
        source_release_run_attempt: String(runAttempt),
      },
    });
  });

  test("accepts Version bot login normalization with the same stable identity", async () => {
    const fixture = dispatchFixture({
      author: {
        login: "github-actions",
        id: RELEASE_AUTOMATION_CONTRACT.versionAuthor.id,
        type: RELEASE_AUTOMATION_CONTRACT.versionAuthor.type,
      },
    });
    await expect(
      validateVersionPrDispatch({
        env: releasePushEnv(),
        fetchImpl: fixture.fetchImpl,
        logger: { log() {} },
      }),
    ).resolves.toEqual({ prNumber: pullNumber, headSha, baseSha });
    expect(fixture.requests.filter((request) => request.method === "POST")).toHaveLength(1);
  });

  test("waits for the exact Version PR base projection before dispatching", async () => {
    const fixture = dispatchFixture({ stalePullReads: 1 });
    const sleeps: number[] = [];
    const result = await validateVersionPrDispatch({
      env: releasePushEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
      projectionAttempts: 2,
      projectionDelayMs: 7,
      projectionSleep: async (milliseconds: number) => {
        sleeps.push(milliseconds);
      },
    });
    expect(result).toEqual({ prNumber: pullNumber, headSha, baseSha });
    expect(sleeps).toEqual([7]);
    expect(
      fixture.requests.filter((request) => request.path.endsWith(`/pulls/${pullNumber}`)),
    ).toHaveLength(3);
    expect(fixture.requests.filter((request) => request.method === "POST")).toHaveLength(1);
  });

  test("fails closed when the Version PR projection never converges", async () => {
    const fixture = dispatchFixture({ stalePullReads: 3 });
    await expect(
      validateVersionPrDispatch({
        env: releasePushEnv(),
        fetchImpl: fixture.fetchImpl,
        projectionAttempts: 2,
        projectionDelayMs: 0,
        projectionSleep: async () => {},
      }),
    ).rejects.toThrow("Version PR base SHA changed");
    expect(fixture.requests.some((request) => request.method === "POST")).toBe(false);
  });

  test("waits for the Version PR head and direct branch topology to converge", async () => {
    const oldHeadSha = "8".repeat(40);
    const fixture = dispatchFixture({
      pullBases: ["9".repeat(40), baseSha, baseSha, baseSha],
      pullHeads: [oldHeadSha, oldHeadSha, headSha, headSha],
    });
    const sleeps: number[] = [];
    await expect(
      validateVersionPrDispatch({
        env: releasePushEnv(),
        fetchImpl: fixture.fetchImpl,
        logger: { log() {} },
        projectionAttempts: 3,
        projectionDelayMs: 7,
        projectionSleep: async (milliseconds: number) => {
          sleeps.push(milliseconds);
        },
      }),
    ).resolves.toEqual({ prNumber: pullNumber, headSha, baseSha });
    expect(sleeps).toEqual([7, 7]);
    expect(
      fixture.requests.filter((request) => request.path.endsWith(`/pulls/${pullNumber}`)),
    ).toHaveLength(4);
    expect(fixture.requests.filter((request) => request.method === "POST")).toHaveLength(1);
  });

  test("rejects a human-authored Version PR without dispatching", async () => {
    const fixture = dispatchFixture({
      author: { login: "jorgensandhaug", id: 55702375, type: "User" },
      stalePullReads: 3,
    });
    const sleeps: number[] = [];
    await expect(
      validateVersionPrDispatch({
        env: releasePushEnv(),
        fetchImpl: fixture.fetchImpl,
        projectionAttempts: 3,
        projectionDelayMs: 7,
        projectionSleep: async (milliseconds: number) => {
          sleeps.push(milliseconds);
        },
      }),
    ).rejects.toThrow("Version PR author numeric identity changed");
    expect(sleeps).toEqual([]);
    expect(fixture.requests.some((request) => request.method === "POST")).toBe(false);
  });

  test("rejects fork identity and stale main before dispatch", async () => {
    const fork = dispatchFixture({ headRepository: "attacker/opengeni" });
    await expect(
      validateVersionPrDispatch({
        env: releasePushEnv(),
        fetchImpl: fork.fetchImpl,
      }),
    ).rejects.toThrow("Version PR is not from the base repository");
    const stale = dispatchFixture({ mainSha: "9".repeat(40) });
    await expect(
      validateVersionPrDispatch({
        env: releasePushEnv(),
        fetchImpl: stale.fetchImpl,
      }),
    ).rejects.toThrow("default branch differs from the admitted base SHA");
  });
});

function admissionFixture(
  options: {
    seal?: boolean;
    release?: Record<string, unknown> | null;
    releaseHeadRefSha?: string;
    sourceAdmissionConclusion?: string;
    sourceConclusion?: string | null;
    sourceEvent?: string;
    sourcePath?: string;
    sourceStatus?: string;
    pullBaseSha?: string;
    pullBaseTreeSha?: string;
    pullMergeBaseSha?: string;
    pullMergeBaseTreeSha?: string;
    terminalMainSha?: string;
  } = {},
) {
  const requests: RequestRecord[] = [];
  const checks: Array<Record<string, any>> = [];
  let nextCheckId = 850;
  let retainedHeadSha = options.releaseHeadRefSha;
  let retainedRelease = options.release ?? null;
  const pullBaseSha = options.pullBaseSha ?? baseSha;
  const pullBaseTreeSha = options.pullBaseTreeSha ?? baseTreeSha;
  const pullMergeBaseSha = options.pullMergeBaseSha ?? pullBaseSha;
  const pullMergeBaseTreeSha = options.pullMergeBaseTreeSha ?? pullBaseTreeSha;
  const prefix = `/repos/${RELEASE_AUTOMATION_CONTRACT.repository}`;
  async function fetchImpl(input: string | URL | Request, init?: RequestInit) {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({
      method,
      path: url.pathname,
      query: url.searchParams,
      body,
    });
    if (method === "POST" && options.seal && url.pathname === `${prefix}/git/refs`) {
      retainedHeadSha = body?.sha;
      return response(
        {
          ref: body?.ref,
          object: { type: "commit", sha: body?.sha },
        },
        201,
      );
    }
    if (method === "POST" && options.seal && url.pathname === `${prefix}/releases`) {
      retainedRelease = releaseHeadRelease(headSha);
      return response(retainedRelease, 201);
    }
    if (method === "POST" && options.seal && url.pathname === `${prefix}/check-runs`) {
      const check = {
        ...body,
        id: nextCheckId++,
        app: RELEASE_AUTOMATION_CONTRACT.githubActionsApp,
      };
      checks.push(check);
      return response(check, 201);
    }
    const checkMatch = url.pathname.match(new RegExp(`^${prefix}/check-runs/(\\d+)$`));
    if (method === "PATCH" && options.seal && checkMatch) {
      const check = checks.find((candidate) => candidate.id === Number(checkMatch[1]));
      if (!check) return response({ message: "missing check" }, 404);
      Object.assign(check, body);
      return response(check);
    }
    if (method !== "GET") return response({ message: "read-only fixture" }, 405);
    if (url.pathname === prefix) return response(repository());
    if (url.pathname === `${prefix}/git/ref/heads/main`)
      return response(mainRef(options.terminalMainSha ?? baseSha));
    if (url.pathname === `${prefix}/pulls/${pullNumber}`)
      return response(versionPull({ base: pullBaseSha }));
    if (url.pathname === `${prefix}/actions/runs/${runId}`)
      return response({
        id: runId,
        run_attempt: runAttempt,
        event: options.sourceEvent ?? "push",
        status: options.sourceStatus ?? "completed",
        conclusion: options.sourceConclusion === undefined ? "success" : options.sourceConclusion,
        path: options.sourcePath ?? RELEASE_AUTOMATION_CONTRACT.releaseWorkflowPath,
        head_branch: "main",
        head_sha: baseSha,
        repository: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
        head_repository: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
      });
    if (url.pathname === `${prefix}/git/commits/${pullBaseSha}`)
      return response({
        sha: pullBaseSha,
        tree: { sha: pullBaseTreeSha },
        parents: [{ sha: "a".repeat(40) }],
      });
    if (
      pullMergeBaseSha !== pullBaseSha &&
      url.pathname === `${prefix}/git/commits/${pullMergeBaseSha}`
    )
      return response({
        sha: pullMergeBaseSha,
        tree: { sha: pullMergeBaseTreeSha },
        parents: [{ sha: "4".repeat(40) }],
      });
    if (url.pathname === `${prefix}/git/commits/${headSha}`)
      return response({
        sha: headSha,
        tree: { sha: headTreeSha },
        parents: [{ sha: pullMergeBaseSha }],
      });
    if (url.pathname === `${prefix}/git/ref/heads/changeset-release/main`)
      return response({
        ref: "refs/heads/changeset-release/main",
        object: { type: "commit", sha: headSha },
      });
    if (
      options.seal &&
      url.pathname ===
        `${prefix}/git/ref/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`
    ) {
      if (retainedHeadSha === undefined)
        return response({ message: "missing release head ref" }, 404);
      return response({
        ref: `refs/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`,
        object: { type: "commit", sha: retainedHeadSha },
      });
    }
    if (
      options.seal &&
      url.pathname ===
        `${prefix}/releases/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`
    )
      return retainedRelease === null
        ? response({ message: "missing release head release" }, 404)
        : response(retainedRelease);
    if (options.seal && url.pathname === `${prefix}/commits/${headSha}/check-runs`)
      return response({
        check_runs: [
          ...(!url.searchParams.get("check_name") ||
          url.searchParams.get("check_name") === RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission
            ? [
                {
                  name: RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
                  head_sha: headSha,
                  status: "completed",
                  conclusion: options.sourceAdmissionConclusion ?? "success",
                  app: RELEASE_AUTOMATION_CONTRACT.githubActionsApp,
                },
              ]
            : []),
          ...checks.filter(
            (check) =>
              !url.searchParams.get("check_name") ||
              check.name === url.searchParams.get("check_name"),
          ),
        ],
      });
    if (url.pathname === `${prefix}/compare/${pullBaseSha}...${headSha}`)
      return response({
        status: pullMergeBaseSha === pullBaseSha ? "ahead" : "diverged",
        base_commit: { sha: pullBaseSha },
        merge_base_commit: { sha: pullMergeBaseSha },
        commits: [{ sha: headSha }],
        behind_by: pullMergeBaseSha === pullBaseSha ? 0 : 4,
        ahead_by: 1,
        total_commits: 1,
      });
    if (
      options.terminalMainSha !== undefined &&
      url.pathname === `${prefix}/compare/${baseSha}...${options.terminalMainSha}`
    )
      return response({
        status: "ahead",
        base_commit: { sha: baseSha },
        merge_base_commit: { sha: baseSha },
        commits: [{ sha: options.terminalMainSha }],
        behind_by: 0,
        ahead_by: 1,
        total_commits: 1,
      });
    if (url.pathname === `${prefix}/pulls/${pullNumber}/files`)
      return response([{ filename: "package.json", status: "modified" }]);
    if (url.pathname === `${prefix}/git/trees/${pullMergeBaseTreeSha}`)
      return response({
        sha: pullMergeBaseTreeSha,
        truncated: false,
        tree: [
          {
            path: "package.json",
            mode: "100644",
            type: "blob",
            sha: "1".repeat(40),
          },
        ],
      });
    if (url.pathname === `${prefix}/git/trees/${headTreeSha}`)
      return response({
        sha: headTreeSha,
        truncated: false,
        tree: [
          {
            path: "package.json",
            mode: "100644",
            type: "blob",
            sha: "2".repeat(40),
          },
        ],
      });
    return response({ message: `unexpected GET ${url.pathname}` }, 404);
  }
  return { checks, fetchImpl, requests };
}

describe("automation CI admission", () => {
  test("reuses exact current-base source admission for the trusted source run", async () => {
    const fixture = admissionFixture();
    const result = await validateVersionPrCiAdmission({
      env: automationCiEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
    });
    expect(result).toMatchObject({ prNumber: pullNumber, baseSha, headSha });
    expect(result.admission).toMatchObject({
      baseSha,
      headSha,
      baseTreeSha,
      headTreeSha,
    });
    expect(fixture.requests.every((request) => request.method === "GET")).toBe(true);
  });

  test("rejects a source run that is not a trusted Version PR producer", async () => {
    const fixture = admissionFixture({ sourceEvent: "pull_request" });
    await expect(
      validateVersionPrCiAdmission({
        env: automationCiEnv(),
        fetchImpl: fixture.fetchImpl,
        logger: { log() {} },
      }),
    ).rejects.toThrow("source run is not a trusted Version PR producer");
  });

  test("admits a workflow_dispatch Open Version PR producer run", async () => {
    const fixture = admissionFixture({
      sourceEvent: "workflow_dispatch",
      sourcePath: RELEASE_AUTOMATION_CONTRACT.openVersionPrWorkflowPath,
    });
    const result = await validateVersionPrCiAdmission({
      env: automationCiEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
    });
    expect(result).toMatchObject({ prNumber: pullNumber, baseSha, headSha });
  });

  test("keeps an admitted Version PR valid while main advances", async () => {
    const advancedMainSha = "9".repeat(40);
    const fixture = admissionFixture({ terminalMainSha: advancedMainSha });
    const result = await validateVersionPrCiAdmission({
      env: automationCiEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
    });
    expect(result).toMatchObject({ prNumber: pullNumber, baseSha, headSha });
    expect(result.admission.currentMainSha).toBe(advancedMainSha);
  });

  test("rejects a failed source Release run", async () => {
    const fixture = admissionFixture({ sourceConclusion: "failure" });
    await expect(
      validateVersionPrCiAdmission({
        env: automationCiEnv(),
        fetchImpl: fixture.fetchImpl,
        logger: { log() {} },
      }),
    ).rejects.toThrow("neither in progress nor successfully completed");
  });

  test("rejects dispatch context drift before reading provider state", async () => {
    const fixture = admissionFixture();
    await expect(
      validateVersionPrCiAdmission({
        env: automationCiEnv({ GITHUB_WORKFLOW_SHA: "9".repeat(40) }),
        fetchImpl: fixture.fetchImpl,
      }),
    ).rejects.toThrow("workflow source SHA differs from its event SHA");
    expect(fixture.requests).toHaveLength(0);
  });
});

function sealReleaseHeadEnv(overrides: Record<string, string> = {}) {
  return {
    GITHUB_API_URL: RELEASE_AUTOMATION_CONTRACT.apiUrl,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REPOSITORY: RELEASE_AUTOMATION_CONTRACT.repository,
    GITHUB_SERVER_URL: RELEASE_AUTOMATION_CONTRACT.serverUrl,
    GITHUB_SHA: baseSha,
    GITHUB_TOKEN: "fixture-token",
    GITHUB_RUN_ID: "789",
    GITHUB_WORKFLOW_REF:
      `${RELEASE_AUTOMATION_CONTRACT.repository}/` +
      `${RELEASE_AUTOMATION_CONTRACT.sealWorkflowPath}@refs/heads/main`,
    GITHUB_WORKFLOW_SHA: baseSha,
    RELEASE_HEAD_PR_NUMBER: String(pullNumber),
    RELEASE_HEAD_BASE_SHA: baseSha,
    RELEASE_HEAD_SHA: headSha,
    ...overrides,
  };
}

describe("release head evidence retention", () => {
  test("revalidates and idempotently retains an exact admitted open PR head", async () => {
    const fixture = admissionFixture({ seal: true });
    const first = await sealReleaseHeadEvidence({
      env: sealReleaseHeadEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
    });
    const second = await sealReleaseHeadEvidence({
      env: sealReleaseHeadEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
    });
    expect(first).toMatchObject({
      prNumber: pullNumber,
      baseSha,
      headSha,
      releaseHead: {
        name: `${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`,
        ref: `refs/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`,
        sha: headSha,
      },
      releaseHeadRelease: {
        id: releaseHeadReleaseId,
        tagName: `${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`,
        name: `${RELEASE_AUTOMATION_CONTRACT.releaseHeadReleaseNamePrefix}${headSha}`,
        immutable: true,
        draft: false,
        prerelease: true,
        authorId: RELEASE_AUTOMATION_CONTRACT.versionAuthor.id,
        authorLogin: RELEASE_AUTOMATION_CONTRACT.versionAuthor.login,
        authorType: RELEASE_AUTOMATION_CONTRACT.versionAuthor.type,
      },
    });
    expect(second.releaseHead).toEqual(first.releaseHead);
    expect(second.releaseHeadRelease).toEqual(first.releaseHeadRelease);
    expect(
      fixture.requests.filter(
        (request) => request.method === "POST" && request.path.endsWith("/git/refs"),
      ),
    ).toHaveLength(1);
    expect(
      fixture.requests.filter(
        (request) => request.method === "POST" && request.path.endsWith("/releases"),
      ),
    ).toEqual([
      expect.objectContaining({
        body: {
          tag_name: `${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`,
          name: `${RELEASE_AUTOMATION_CONTRACT.releaseHeadReleaseNamePrefix}${headSha}`,
          body:
            `Provider-retained exact release-source head ${headSha}. ` +
            "This prerelease exists only as immutable source-retention evidence.",
          draft: false,
          prerelease: true,
          make_latest: "false",
        },
      }),
    ]);
    expect(fixture.checks).toHaveLength(1);
    expect(fixture.checks[0]).toMatchObject({
      name: RELEASE_AUTOMATION_CONTRACT.checks.releaseHeadRetention,
      head_sha: headSha,
      status: "completed",
      conclusion: "success",
    });
    expect(fixture.checks[0]?.external_id).toMatch(
      new RegExp(
        `^opengeni:release-automation:release-head-retention:v2:` +
          `pr:${pullNumber}:head:${headSha}:release-sha256:[0-9a-f]{64}$`,
      ),
    );
    expect(
      fixture.requests.filter(
        (request) => request.method === "POST" && request.path.endsWith("/check-runs"),
      ),
    ).toHaveLength(1);
    expect(fixture.requests.filter((request) => request.method === "PATCH")).toHaveLength(3);
  });

  test("retains an immutable stale-event head without equating its PR base to current main", async () => {
    const fixture = admissionFixture({
      seal: true,
      pullBaseSha: staleEventBaseSha,
      pullBaseTreeSha: staleEventBaseTreeSha,
      pullMergeBaseSha: staleMergeBaseSha,
      pullMergeBaseTreeSha: staleMergeBaseTreeSha,
    });
    const result = await sealReleaseHeadEvidence({
      env: sealReleaseHeadEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
    });

    expect(result.admission).toMatchObject({
      baseSha: staleEventBaseSha,
      baseTreeSha: staleMergeBaseTreeSha,
      currentMainSha: baseSha,
      headSha,
      patchBaseSha: staleMergeBaseSha,
      workflowSha: baseSha,
    });
    expect(result.releaseHead.sha).toBe(headSha);
    expect(result.sourceAdmission).toEqual({
      name: RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
      appSlug: RELEASE_AUTOMATION_CONTRACT.githubActionsApp.slug,
      appId: RELEASE_AUTOMATION_CONTRACT.githubActionsApp.id,
    });
  });

  test("fails before mutation when the exact-head source-admission check is not successful", async () => {
    const fixture = admissionFixture({
      seal: true,
      sourceAdmissionConclusion: "failure",
    });
    await expect(
      sealReleaseHeadEvidence({
        env: sealReleaseHeadEnv(),
        fetchImpl: fixture.fetchImpl,
      }),
    ).rejects.toThrow("did not complete successfully");
    expect(fixture.requests.some((request) => request.method === "POST")).toBe(false);
  });

  test("rejects an existing mutable release before publishing retention evidence", async () => {
    const fixture = admissionFixture({
      seal: true,
      releaseHeadRefSha: headSha,
      release: { ...releaseHeadRelease(), immutable: false },
    });
    await expect(
      sealReleaseHeadEvidence({
        env: sealReleaseHeadEnv(),
        fetchImpl: fixture.fetchImpl,
      }),
    ).rejects.toThrow("is not a published immutable prerelease");
    expect(fixture.requests.some((request) => request.method === "POST")).toBe(false);
  });

  test("rejects a conflicting retained head and workflow/base drift", async () => {
    const fixture = admissionFixture({
      seal: true,
      releaseHeadRefSha: "9".repeat(40),
    });
    await expect(
      sealReleaseHeadEvidence({
        env: sealReleaseHeadEnv(),
        fetchImpl: fixture.fetchImpl,
      }),
    ).rejects.toThrow("release head evidence ref points to another commit");
    const drift = admissionFixture({ seal: true });
    await expect(
      sealReleaseHeadEvidence({
        env: sealReleaseHeadEnv({ GITHUB_WORKFLOW_SHA: "8".repeat(40) }),
        fetchImpl: drift.fetchImpl,
      }),
    ).rejects.toThrow("workflow source SHA differs from its event SHA");
    expect(drift.requests).toHaveLength(0);
  });
});

function retainControllerEnv(overrides: Record<string, string> = {}) {
  return {
    GITHUB_API_URL: RELEASE_AUTOMATION_CONTRACT.apiUrl,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REPOSITORY: RELEASE_AUTOMATION_CONTRACT.repository,
    GITHUB_SERVER_URL: RELEASE_AUTOMATION_CONTRACT.serverUrl,
    GITHUB_SHA: headSha,
    GITHUB_TOKEN: "fixture-token",
    GITHUB_WORKFLOW_REF:
      `${RELEASE_AUTOMATION_CONTRACT.repository}/` +
      `${RELEASE_AUTOMATION_CONTRACT.retainControllerWorkflowPath}@refs/heads/main`,
    GITHUB_WORKFLOW_SHA: headSha,
    RELEASE_CONTROLLER_SHA: headSha,
    ...overrides,
  };
}

function retainControllerFixture() {
  const requests: RequestRecord[] = [];
  let refRetained = false;
  let releaseRetained = false;
  const prefix = `/repos/${RELEASE_AUTOMATION_CONTRACT.repository}`;
  async function fetchImpl(input: string | URL | Request, init?: RequestInit) {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({
      method,
      path: url.pathname,
      query: url.searchParams,
      body,
    });
    if (method === "POST" && url.pathname === `${prefix}/git/refs`) {
      refRetained = true;
      return response({ ref: body?.ref, object: { type: "commit", sha: body?.sha } }, 201);
    }
    if (method === "POST" && url.pathname === `${prefix}/releases`) {
      releaseRetained = true;
      return response(releaseHeadRelease(headSha), 201);
    }
    if (method !== "GET") return response({ message: "unsupported" }, 405);
    if (url.pathname === prefix) return response(repository());
    if (url.pathname === `${prefix}/git/ref/heads/main`) return response(mainRef(headSha));
    if (url.pathname === `${prefix}/git/commits/${headSha}`)
      return response({
        sha: headSha,
        tree: { sha: headTreeSha },
        parents: [{ sha: baseSha }],
      });
    if (
      url.pathname ===
      `${prefix}/git/ref/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`
    ) {
      return refRetained
        ? response({
            ref: `refs/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`,
            object: { type: "commit", sha: headSha },
          })
        : response({ message: "missing" }, 404);
    }
    if (
      url.pathname ===
      `${prefix}/releases/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`
    ) {
      return releaseRetained
        ? response(releaseHeadRelease(headSha))
        : response({ message: "missing" }, 404);
    }
    return response({ message: `unexpected ${method} ${url.pathname}` }, 404);
  }
  return { fetchImpl, requests };
}

describe("current-main release controller retention", () => {
  test("idempotently retains only the exact current workflow SHA", async () => {
    const fixture = retainControllerFixture();
    const first = await retainCurrentMainControllerEvidence({
      env: retainControllerEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
    });
    const second = await retainCurrentMainControllerEvidence({
      env: retainControllerEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
    });
    expect(first.controllerSha).toBe(headSha);
    expect(first.releaseHead.sha).toBe(headSha);
    expect(second.releaseHeadRelease).toEqual(first.releaseHeadRelease);
    expect(
      fixture.requests.filter(
        (request) => request.method === "POST" && request.path.endsWith("/git/refs"),
      ),
    ).toHaveLength(1);
    expect(
      fixture.requests.filter(
        (request) => request.method === "POST" && request.path.endsWith("/releases"),
      ),
    ).toHaveLength(1);
  });

  test("rejects a target that differs from the workflow SHA before provider access", async () => {
    const fixture = retainControllerFixture();
    await expect(
      retainCurrentMainControllerEvidence({
        env: retainControllerEnv({ RELEASE_CONTROLLER_SHA: baseSha }),
        fetchImpl: fixture.fetchImpl,
      }),
    ).rejects.toThrow("retained controller differs from workflow SHA");
    expect(fixture.requests).toHaveLength(0);
  });
});

function recoverySealEnv(overrides: Record<string, string> = {}) {
  return {
    GITHUB_API_URL: RELEASE_AUTOMATION_CONTRACT.apiUrl,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REPOSITORY: RELEASE_AUTOMATION_CONTRACT.repository,
    GITHUB_SERVER_URL: RELEASE_AUTOMATION_CONTRACT.serverUrl,
    GITHUB_SHA: currentMainSha,
    GITHUB_TOKEN: "fixture-token",
    GITHUB_RUN_ATTEMPT: String(recoveryRunAttempt),
    GITHUB_RUN_ID: String(recoveryRunId),
    GITHUB_WORKFLOW_REF:
      `${RELEASE_AUTOMATION_CONTRACT.repository}/` +
      `${RELEASE_AUTOMATION_CONTRACT.sealWorkflowPath}@refs/heads/main`,
    GITHUB_WORKFLOW_SHA: currentMainSha,
    RELEASE_HEAD_PR_NUMBER: String(pullNumber),
    RELEASE_HEAD_BASE_SHA: baseSha,
    RELEASE_HEAD_SHA: headSha,
    RELEASE_HEAD_MERGED_SOURCE_SHA: mergeSha,
    ...overrides,
  };
}

function recoverySealFixture(
  options: {
    currentMainContainsSource?: boolean;
    existingSourceAdmission?: boolean;
    headRefs?: string[];
    headRepositories?: string[];
    pullAuthors?: Array<Record<string, unknown>>;
    originalSourceAdmissions?: Array<Record<string, unknown>>;
    existingRecoveryChecks?: Array<Record<string, unknown>>;
    releaseHeadRef?: Record<string, unknown> | null;
    release?: Record<string, unknown> | null;
    refCreateStatus?: number;
    retentionCheck?: Record<string, unknown>;
    tagLookupStatus?: number;
    releaseLookupStatus?: number;
    sourceTreeSha?: string;
    hotfix?: boolean;
    // GitHub's check-run listing lags its own create: a POSTed check is
    // missing from the next name-filtered listing.
    checkListingLag?: boolean;
  } = {},
) {
  const requests: RequestRecord[] = [];
  const checks: Array<Record<string, any>> = [];
  const unlisted = new Set<number>();
  checks.push(...(options.existingRecoveryChecks ?? []));
  const prefix = `/repos/${RELEASE_AUTOMATION_CONTRACT.repository}`;
  const releaseTag = `${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`;
  const merger = { login: "merge-maintainer", id: 1234567, type: "User" };
  let nextCheckId = 900;
  let pullReads = 0;
  const valueAt = <T>(values: T[] | undefined, index: number, fallback: T) =>
    values?.[Math.min(index, values.length - 1)] ?? fallback;
  const mergedPull = {
    number: pullNumber,
    html_url:
      `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}` +
      `/pull/${pullNumber}`,
    state: "closed",
    merged: true,
    merge_commit_sha: mergeSha,
    merged_at: "2026-07-27T09:00:00Z",
    draft: false,
    user: RELEASE_AUTOMATION_CONTRACT.releaseApprover,
    merged_by: merger,
    base: {
      ref: options.hotfix ? "production" : "main",
      sha: baseSha,
      repo: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
    },
    head: {
      ref: options.hotfix ? "hotfix/urgent-fix" : "codex/release-chart-0.22.24",
      sha: headSha,
      repo: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
    },
    commits: 1,
    changed_files: 1,
    requested_reviewers: [],
  };
  const sourceAdmission = {
    name: RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
    head_sha: headSha,
    status: "completed",
    conclusion: "success",
    app: RELEASE_AUTOMATION_CONTRACT.githubActionsApp,
  };
  let releaseHeadRef =
    options.releaseHeadRef === undefined
      ? {
          ref: `refs/tags/${releaseTag}`,
          object: { type: "commit", sha: headSha },
        }
      : options.releaseHeadRef;
  let release = options.release === undefined ? releaseHeadRelease() : options.release;
  if (options.retentionCheck) checks.push(options.retentionCheck);
  async function fetchImpl(input: string | URL | Request, init?: RequestInit) {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({
      method,
      path: url.pathname,
      query: url.searchParams,
      body,
    });
    if (method === "POST" && url.pathname === `${prefix}/check-runs`) {
      const check = {
        ...body,
        id: nextCheckId++,
        app: RELEASE_AUTOMATION_CONTRACT.githubActionsApp,
      };
      checks.push(check);
      if (options.checkListingLag) unlisted.add(check.id);
      return response(check, 201);
    }
    const checkMatch = url.pathname.match(new RegExp(`^${prefix}/check-runs/(\\d+)$`));
    if (method === "PATCH" && checkMatch) {
      const check = checks.find((candidate) => candidate.id === Number(checkMatch[1]));
      if (!check) return response({ message: "missing check" }, 404);
      Object.assign(check, body);
      return response(check);
    }
    if (method === "POST" && url.pathname === `${prefix}/git/refs`) {
      if (options.refCreateStatus !== undefined)
        return response({ message: "ref create rejected" }, options.refCreateStatus);
      if (releaseHeadRef !== null) return response({ message: "ref already exists" }, 422);
      releaseHeadRef = {
        ref: body?.ref,
        object: { type: "commit", sha: body?.sha },
      };
      return response(releaseHeadRef, 201);
    }
    if (method === "POST" && url.pathname === `${prefix}/releases`) {
      if (release !== null) return response({ message: "release already exists" }, 422);
      release = releaseHeadRelease();
      return response(release, 201);
    }
    if (method !== "GET") return response({ message: "unexpected mutation" }, 405);
    if (url.pathname === prefix) return response(repository());
    if (url.pathname === `${prefix}/git/ref/heads/main`) return response(mainRef(currentMainSha));
    if (url.pathname === `${prefix}/git/ref/heads/production`)
      return response({ ref: "refs/heads/production", object: { type: "commit", sha: mergeSha } });
    if (url.pathname === `${prefix}/pulls/${pullNumber}`) {
      const readIndex = pullReads;
      pullReads += 1;
      return response({
        ...mergedPull,
        user: valueAt(options.pullAuthors, readIndex, RELEASE_AUTOMATION_CONTRACT.releaseApprover),
        head: {
          ...mergedPull.head,
          ref: valueAt(options.headRefs, readIndex, mergedPull.head.ref),
          repo: {
            full_name: valueAt(
              options.headRepositories,
              readIndex,
              RELEASE_AUTOMATION_CONTRACT.repository,
            ),
          },
        },
      });
    }
    if (url.pathname === `${prefix}/git/commits/${mergeSha}`)
      return response({
        sha: mergeSha,
        tree: { sha: options.sourceTreeSha ?? headTreeSha },
        parents: [{ sha: baseSha }, { sha: headSha }],
      });
    if (url.pathname === `${prefix}/git/commits/${baseSha}`)
      return response({
        sha: baseSha,
        tree: { sha: baseTreeSha },
        parents: [{ sha: "1".repeat(40) }],
      });
    if (url.pathname === `${prefix}/git/commits/${headSha}`)
      return response({
        sha: headSha,
        tree: { sha: headTreeSha },
        parents: [{ sha: baseSha }],
      });
    if (url.pathname === `${prefix}/issues/${pullNumber}/timeline`)
      return response([
        {
          id: 7002,
          node_id: "ME_recovery_fixture",
          url: `${RELEASE_AUTOMATION_CONTRACT.apiUrl}${prefix}/issues/events/7002`,
          event: "merged",
          actor: merger,
          commit_id: mergeSha,
          commit_url: `${RELEASE_AUTOMATION_CONTRACT.apiUrl}${prefix}/commits/${mergeSha}`,
          created_at: "2026-07-27T09:00:00Z",
        },
      ]);
    if (url.pathname === `${prefix}/compare/${mergeSha}...${currentMainSha}`)
      return response({
        status: options.currentMainContainsSource === false ? "diverged" : "ahead",
        base_commit: { sha: mergeSha },
        merge_base_commit: {
          sha: options.currentMainContainsSource === false ? baseSha : mergeSha,
        },
        behind_by: options.currentMainContainsSource === false ? 1 : 0,
        ahead_by: 1,
        total_commits: 1,
      });
    if (url.pathname === `${prefix}/compare/${baseSha}...${headSha}`)
      return response({
        status: "ahead",
        base_commit: { sha: baseSha },
        merge_base_commit: { sha: baseSha },
        behind_by: 0,
        ahead_by: 1,
        total_commits: 1,
        commits: [{ sha: headSha }],
      });
    if (url.pathname === `${prefix}/pulls/${pullNumber}/files`)
      return response([{ filename: "package.json", status: "modified" }]);
    if (url.pathname === `${prefix}/git/trees/${baseTreeSha}`)
      return response({
        sha: baseTreeSha,
        truncated: false,
        tree: [
          {
            path: "package.json",
            mode: "100644",
            type: "blob",
            sha: "1".repeat(40),
          },
        ],
      });
    if (url.pathname === `${prefix}/git/trees/${headTreeSha}`)
      return response({
        sha: headTreeSha,
        truncated: false,
        tree: [
          {
            path: "package.json",
            mode: "100644",
            type: "blob",
            sha: "2".repeat(40),
          },
        ],
      });
    if (url.pathname === `${prefix}/commits/${headSha}/check-runs`) {
      const checkName = url.searchParams.get("check_name");
      const originalSourceAdmissions =
        options.originalSourceAdmissions ??
        (options.existingSourceAdmission ? [sourceAdmission] : []);
      const listed = checks.filter((check) => !unlisted.has(check.id));
      unlisted.clear();
      return response({
        check_runs: checkName
          ? listed.filter((check) => check.name === checkName)
          : [...originalSourceAdmissions, ...listed],
      });
    }
    if (url.pathname === `${prefix}/git/ref/tags/${releaseTag}`) {
      if (options.tagLookupStatus !== undefined)
        return response({ message: "tag lookup failed" }, options.tagLookupStatus);
      return releaseHeadRef === null
        ? response({ message: "missing release head ref" }, 404)
        : response(releaseHeadRef);
    }
    if (url.pathname === `${prefix}/releases/tags/${releaseTag}`) {
      if (options.releaseLookupStatus !== undefined)
        return response({ message: "release lookup failed" }, options.releaseLookupStatus);
      return release === null
        ? response({ message: "missing immutable release" }, 404)
        : response(release);
    }
    return response({ message: `unexpected GET ${url.pathname}` }, 404);
  }
  return { checks, fetchImpl, requests };
}

describe("release head retention recovery", () => {
  test("creates one canonical recovery receipt when draft-to-ready emitted duplicate original admissions", async () => {
    const fixture = recoverySealFixture({
      originalSourceAdmissions: [
        {
          id: 101,
          name: RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
          head_sha: headSha,
          status: "completed",
          conclusion: "success",
          external_id: "draft-source-admission",
          app: RELEASE_AUTOMATION_CONTRACT.githubActionsApp,
        },
        {
          id: 102,
          name: RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
          head_sha: headSha,
          status: "completed",
          conclusion: "success",
          external_id: "ready-source-admission",
          app: RELEASE_AUTOMATION_CONTRACT.githubActionsApp,
        },
      ],
    });

    const result = await recoverReleaseHeadEvidence({
      env: recoverySealEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
      now: () => new Date("2026-07-27T09:30:00Z"),
    });

    expect(result.sourceAdmission).toEqual({
      name: RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
      appSlug: RELEASE_AUTOMATION_CONTRACT.githubActionsApp.slug,
      appId: RELEASE_AUTOMATION_CONTRACT.githubActionsApp.id,
    });
    expect(
      fixture.checks.filter(
        (check) =>
          check.name === RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission &&
          check.external_id === recoveredSourceAdmissionExternalId(),
      ),
    ).toHaveLength(1);
  });

  test("migrates the prior deterministic recovery check in place", async () => {
    const legacyExternalId = String.raw`opengeni:release-automation:source-admission:v1:pr:${pullNumber}:head:${headSha}`;
    const fixture = recoverySealFixture({
      existingRecoveryChecks: [
        {
          id: 777,
          name: RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
          head_sha: headSha,
          status: "completed",
          conclusion: "success",
          external_id: legacyExternalId,
          app: RELEASE_AUTOMATION_CONTRACT.githubActionsApp,
        },
      ],
    });

    await recoverReleaseHeadEvidence({
      env: recoverySealEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
      now: () => new Date("2026-07-27T09:30:00Z"),
    });

    expect(
      fixture.checks.filter(
        (check) => check.name === RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
      ),
    ).toEqual([
      expect.objectContaining({
        id: 777,
        external_id: recoveredSourceAdmissionExternalId(),
        status: "completed",
        conclusion: "success",
      }),
    ]);
    expect(
      fixture.requests.filter(
        (request) =>
          request.method === "POST" &&
          request.path.endsWith("/check-runs") &&
          request.body?.name === RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
      ),
    ).toHaveLength(0);
  });

  test("creates one recovery receipt when duplicate legacy idempotency markers exist", async () => {
    const legacyExternalId = String.raw`opengeni:release-automation:source-admission:v1:pr:${pullNumber}:head:${headSha}`;
    const legacy = (id: number) => ({
      id,
      name: RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
      head_sha: headSha,
      status: "completed",
      conclusion: "success",
      external_id: legacyExternalId,
      app: RELEASE_AUTOMATION_CONTRACT.githubActionsApp,
    });
    const fixture = recoverySealFixture({
      existingRecoveryChecks: [legacy(777), legacy(778)],
    });

    await recoverReleaseHeadEvidence({
      env: recoverySealEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
      now: () => new Date("2026-07-27T09:30:00Z"),
    });

    expect(
      fixture.checks.filter((check) => check.external_id === recoveredSourceAdmissionExternalId()),
    ).toHaveLength(1);
    expect(fixture.checks.filter((check) => check.external_id === legacyExternalId)).toHaveLength(
      2,
    );
  });

  test("creates each recovery check once when the check-run listing lags its own create", async () => {
    const fixture = recoverySealFixture({ checkListingLag: true });

    const result = await recoverReleaseHeadEvidence({
      env: recoverySealEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
      now: () => new Date("2026-07-27T09:30:00Z"),
    });

    expect(result.sourceAdmission).toEqual({
      name: RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
      appSlug: RELEASE_AUTOMATION_CONTRACT.githubActionsApp.slug,
      appId: RELEASE_AUTOMATION_CONTRACT.githubActionsApp.id,
    });
    for (const name of [
      RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
      RELEASE_AUTOMATION_CONTRACT.checks.releaseHeadRetention,
    ]) {
      expect(fixture.checks.filter((check) => check.name === name)).toEqual([
        expect.objectContaining({ status: "completed", conclusion: "success" }),
      ]);
    }
  });

  test("moves one prior v2 recovery check to the current seal run without duplicating it", async () => {
    const fixture = recoverySealFixture();
    const options = {
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
      now: () => new Date("2026-07-27T09:30:00Z"),
    };

    await recoverReleaseHeadEvidence({
      ...options,
      env: recoverySealEnv(),
    });
    await recoverReleaseHeadEvidence({
      ...options,
      env: recoverySealEnv({
        GITHUB_RUN_ID: String(recoveryRunId + 1),
        GITHUB_RUN_ATTEMPT: String(recoveryRunAttempt + 1),
      }),
    });

    expect(
      fixture.checks.filter(
        (check) => check.name === RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
      ),
    ).toEqual([
      expect.objectContaining({
        external_id: recoveredSourceAdmissionExternalId(recoveryRunId + 1, recoveryRunAttempt + 1),
        status: "completed",
        conclusion: "success",
      }),
    ]);
    expect(
      fixture.requests.filter(
        (request) =>
          request.method === "POST" &&
          request.path.endsWith("/check-runs") &&
          request.body?.name === RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
      ),
    ).toHaveLength(1);
  });

  test("rejects duplicate prior v2 recovery checks before mutation", async () => {
    const canonical = (id: number, workflowRunId: number) => ({
      id,
      name: RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
      head_sha: headSha,
      status: "completed",
      conclusion: "success",
      external_id: recoveredSourceAdmissionExternalId(workflowRunId, 1),
      app: RELEASE_AUTOMATION_CONTRACT.githubActionsApp,
    });
    const fixture = recoverySealFixture({
      existingRecoveryChecks: [
        canonical(777, recoveryRunId - 2),
        canonical(778, recoveryRunId - 1),
      ],
    });

    await expect(
      recoverReleaseHeadEvidence({
        env: recoverySealEnv(),
        fetchImpl: fixture.fetchImpl,
        logger: { log() {} },
      }),
    ).rejects.toThrow("multiple check runs share the idempotency marker");
    expect(fixture.requests.every((request) => request.method === "GET")).toBe(true);
  });

  test("creates a clean absent retained pair after every pre-mutation gate and replays idempotently", async () => {
    const fixture = recoverySealFixture({
      releaseHeadRef: null,
      release: null,
    });
    const options = {
      env: recoverySealEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
      now: () => new Date("2026-07-27T09:30:00Z"),
    };
    const result = await recoverReleaseHeadEvidence(options);
    const replay = await recoverReleaseHeadEvidence(options);

    expect(result.releaseHead).toEqual({
      name: `${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`,
      ref: `refs/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`,
      sha: headSha,
    });
    expect(replay.releaseHead).toEqual(result.releaseHead);
    expect(replay.releaseHeadRelease).toEqual(result.releaseHeadRelease);
    expect(
      fixture.requests.filter(
        (request) => request.method === "POST" && request.path.endsWith("/git/refs"),
      ),
    ).toEqual([
      expect.objectContaining({
        body: {
          ref: `refs/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`,
          sha: headSha,
        },
      }),
    ]);
    expect(
      fixture.requests.filter(
        (request) => request.method === "POST" && request.path.endsWith("/releases"),
      ),
    ).toEqual([
      expect.objectContaining({
        body: expect.objectContaining({
          tag_name: `${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`,
          name: `${RELEASE_AUTOMATION_CONTRACT.releaseHeadReleaseNamePrefix}${headSha}`,
          draft: false,
          prerelease: true,
          make_latest: "false",
        }),
      }),
    ]);
    const firstMutation = fixture.requests.findIndex((request) => request.method !== "GET");
    expect(firstMutation).toBeGreaterThan(0);
    expect(
      fixture.requests.slice(0, firstMutation).every((request) => request.method === "GET"),
    ).toBe(true);
    expect(
      fixture.requests
        .slice(0, firstMutation)
        .filter((request) => request.path.endsWith(`/git/ref/tags/${result.releaseHead.name}`)),
    ).toHaveLength(2);
    expect(
      fixture.requests
        .slice(0, firstMutation)
        .filter((request) => request.path.endsWith(`/releases/tags/${result.releaseHead.name}`)),
    ).toHaveLength(2);
    expect(fixture.checks).toHaveLength(2);
  });

  test("retains a hotfix/* head merged into production without main ancestry", async () => {
    const fixture = recoverySealFixture({
      hotfix: true,
      currentMainContainsSource: false,
      releaseHeadRef: null,
      release: null,
    });
    const result = await recoverReleaseHeadEvidence({
      env: recoverySealEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
      now: () => new Date("2026-07-27T09:30:00Z"),
    });
    expect(result.releaseHead.sha).toBe(headSha);
    expect(
      fixture.requests.some((request) => request.path.endsWith("/git/ref/heads/production")),
    ).toBe(true);
    const notHotfix = recoverySealFixture({
      hotfix: true,
      headRefs: ["feature/fix"],
      releaseHeadRef: null,
      release: null,
    });
    await expect(
      recoverReleaseHeadEvidence({
        env: recoverySealEnv(),
        fetchImpl: notHotfix.fetchImpl,
        logger: { log() {} },
      }),
    ).rejects.toThrow("requires a hotfix/* head");
    expect(notHotfix.requests.every((request) => request.method === "GET")).toBe(true);
  });

  test("replays recovery idempotently for a reviewed non-Version release head", async () => {
    const fixture = recoverySealFixture({
      pullAuthors: [
        RELEASE_AUTOMATION_CONTRACT.releaseApprover,
        {
          ...RELEASE_AUTOMATION_CONTRACT.releaseApprover,
          login: "Jorgen-Sandhaug",
        },
        {
          ...RELEASE_AUTOMATION_CONTRACT.releaseApprover,
          login: "renamed-maintainer",
        },
      ],
    });
    const options = {
      env: recoverySealEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
      now: () => new Date("2026-07-27T09:30:00Z"),
    };
    const result = await recoverReleaseHeadEvidence(options);
    const replay = await recoverReleaseHeadEvidence(options);
    expect(result).toMatchObject({
      prNumber: pullNumber,
      baseSha,
      headSha,
      sourceSha: mergeSha,
      mergeMethod: "merge",
      releaseHead: {
        ref: `refs/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`,
        sha: headSha,
      },
    });
    expect(replay.releaseHead).toEqual(result.releaseHead);
    expect(replay.releaseHeadRelease).toEqual(result.releaseHeadRelease);
    expect(fixture.checks).toHaveLength(2);
    for (const name of [
      RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
      RELEASE_AUTOMATION_CONTRACT.checks.releaseHeadRetention,
    ]) {
      expect(fixture.checks.find((check) => check.name === name)).toMatchObject({
        name,
        head_sha: headSha,
        status: "completed",
        conclusion: "success",
      });
    }
    expect(
      fixture.checks.every((check) =>
        check.external_id.includes(`pr:${pullNumber}:head:${headSha}`),
      ),
    ).toBe(true);
    expect(new Set(fixture.checks.map((check) => check.external_id)).size).toBe(2);
    expect(
      fixture.checks.find(
        (check) => check.name === RELEASE_AUTOMATION_CONTRACT.checks.releaseHeadRetention,
      )?.external_id,
    ).toMatch(
      new RegExp(
        `^opengeni:release-automation:release-head-retention:v2:` +
          `pr:${pullNumber}:head:${headSha}:release-sha256:[0-9a-f]{64}$`,
      ),
    );
    expect(
      fixture.requests.some(
        (request) =>
          request.method === "POST" &&
          (request.path.endsWith("/git/refs") || request.path.endsWith("/releases")),
      ),
    ).toBe(false);
  });

  test("retains the reviewed head when the provider squashes it after disjoint main movement", async () => {
    const fixture = recoverySealFixture({
      sourceTreeSha: "9".repeat(40),
      releaseHeadRef: null,
      release: null,
    });

    const result = await recoverReleaseHeadEvidence({
      env: recoverySealEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
      now: () => new Date("2026-07-27T09:30:00Z"),
    });

    expect(result).toMatchObject({
      baseSha,
      headSha,
      sourceSha: mergeSha,
      mergeMethod: "provider-verified-moving-main",
      releaseHead: {
        ref: `refs/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`,
        sha: headSha,
      },
    });
    expect(
      fixture.requests.filter(
        (request) => request.method === "POST" && request.path.endsWith("/git/refs"),
      ),
    ).toHaveLength(1);
    expect(
      fixture.checks.find(
        (check) => check.name === RELEASE_AUTOMATION_CONTRACT.checks.releaseHeadRetention,
      ),
    ).toMatchObject({
      head_sha: headSha,
      status: "completed",
      conclusion: "success",
    });
  });

  test("rejects a conflicting retention check for an exact retained pair before mutation", async () => {
    const fixture = recoverySealFixture();
    const options = {
      env: recoverySealEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
      now: () => new Date("2026-07-27T09:30:00Z"),
    };
    await recoverReleaseHeadEvidence(options);
    const retentionCheck = fixture.checks.find(
      (check) => check.name === RELEASE_AUTOMATION_CONTRACT.checks.releaseHeadRetention,
    );
    expect(retentionCheck).toBeDefined();
    fixture.checks.splice(0, fixture.checks.length, {
      ...retentionCheck,
      external_id: "attacker-preclaim",
    });
    fixture.requests.length = 0;

    await expect(recoverReleaseHeadEvidence(options)).rejects.toThrow(
      "existing check run conflicts with the exact idempotency identity",
    );
    expect(fixture.requests.every((request) => request.method === "GET")).toBe(true);
  });

  test("accepts successful exact retention projections from one check suite", async () => {
    const fixture = recoverySealFixture();
    const options = {
      env: recoverySealEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
      now: () => new Date("2026-07-27T09:30:00Z"),
    };
    await recoverReleaseHeadEvidence(options);
    const retentionCheck = fixture.checks.find(
      (check) => check.name === RELEASE_AUTOMATION_CONTRACT.checks.releaseHeadRetention,
    );
    expect(retentionCheck).toBeDefined();
    Object.assign(retentionCheck!, { check_suite: { id: 123 } });
    fixture.checks.push({
      ...retentionCheck,
      id: Number(retentionCheck?.id) + 1,
      check_suite: { id: 123 },
    });
    fixture.requests.length = 0;

    await expect(recoverReleaseHeadEvidence(options)).resolves.toBeDefined();
    expect(
      fixture.checks.filter(
        (check) => check.name === RELEASE_AUTOMATION_CONTRACT.checks.releaseHeadRetention,
      ),
    ).toHaveLength(2);
    expect(
      fixture.requests.filter(
        (request) =>
          request.method === "PATCH" &&
          request.body?.name === RELEASE_AUTOMATION_CONTRACT.checks.releaseHeadRetention,
      ),
    ).toHaveLength(0);
  });

  test("rejects duplicate exact retention checks for an exact retained pair before mutation", async () => {
    const fixture = recoverySealFixture();
    const options = {
      env: recoverySealEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
      now: () => new Date("2026-07-27T09:30:00Z"),
    };
    await recoverReleaseHeadEvidence(options);
    const retentionCheck = fixture.checks.find(
      (check) => check.name === RELEASE_AUTOMATION_CONTRACT.checks.releaseHeadRetention,
    );
    expect(retentionCheck).toBeDefined();
    fixture.checks.splice(0, fixture.checks.length, retentionCheck!, {
      ...retentionCheck,
      id: Number(retentionCheck?.id) + 1,
    });
    fixture.requests.length = 0;

    await expect(recoverReleaseHeadEvidence(options)).rejects.toThrow(
      "multiple check runs share the idempotency marker",
    );
    expect(fixture.requests.every((request) => request.method === "GET")).toBe(true);
  });

  test("fails closed on recovery author identity substitution or missing identity", async () => {
    for (const [author, message] of [
      [
        { ...RELEASE_AUTOMATION_CONTRACT.releaseApprover, id: 999 },
        "release-head recovery pull-request author numeric identity changed",
      ],
      [
        { ...RELEASE_AUTOMATION_CONTRACT.releaseApprover, type: "Bot" },
        "release-head recovery pull-request author account type changed",
      ],
      [
        { id: RELEASE_AUTOMATION_CONTRACT.releaseApprover.id, type: "User" },
        "pull-request author login is missing",
      ],
    ] as const) {
      const fixture = recoverySealFixture({
        pullAuthors: [RELEASE_AUTOMATION_CONTRACT.releaseApprover, author],
      });
      await expect(
        recoverReleaseHeadEvidence({
          env: recoverySealEnv(),
          fetchImpl: fixture.fetchImpl,
        }),
      ).rejects.toThrow(message);
      expect(fixture.checks).toHaveLength(0);
    }
  });

  test("fails closed before check mutation when recovery head topology changes", async () => {
    const branch = recoverySealFixture({
      headRefs: [
        "codex/release-chart-0.22.24",
        "codex/release-chart-0.22.24",
        "codex/release-chart-0.22.24",
        "attacker/substitute",
      ],
    });
    await expect(
      recoverReleaseHeadEvidence({
        env: recoverySealEnv(),
        fetchImpl: branch.fetchImpl,
      }),
    ).rejects.toThrow("release-head recovery pull-request head branch changed");
    expect(branch.checks).toHaveLength(0);

    const movedRepository = recoverySealFixture({
      headRepositories: [
        RELEASE_AUTOMATION_CONTRACT.repository,
        RELEASE_AUTOMATION_CONTRACT.repository,
        RELEASE_AUTOMATION_CONTRACT.repository,
        "attacker/opengeni",
      ],
    });
    await expect(
      recoverReleaseHeadEvidence({
        env: recoverySealEnv(),
        fetchImpl: movedRepository.fetchImpl,
      }),
    ).rejects.toThrow("release-head recovery pull-request head repository changed");
    expect(movedRepository.checks).toHaveLength(0);
  });

  test("fails closed before mutation on partial retained evidence or main lost ancestry", async () => {
    const missing = recoverySealFixture({ release: null });
    await expect(
      recoverReleaseHeadEvidence({
        env: recoverySealEnv(),
        fetchImpl: missing.fetchImpl,
      }),
    ).rejects.toThrow("release head recovery evidence is only partially present");
    expect(missing.checks).toHaveLength(0);
    expect(missing.requests.every((request) => request.method === "GET")).toBe(true);

    const missingTag = recoverySealFixture({
      releaseHeadRef: null,
      release: releaseHeadRelease(),
    });
    await expect(
      recoverReleaseHeadEvidence({
        env: recoverySealEnv(),
        fetchImpl: missingTag.fetchImpl,
      }),
    ).rejects.toThrow("release head recovery evidence is only partially present");
    expect(missingTag.checks).toHaveLength(0);
    expect(missingTag.requests.every((request) => request.method === "GET")).toBe(true);

    const diverged = recoverySealFixture({ currentMainContainsSource: false });
    await expect(
      recoverReleaseHeadEvidence({
        env: recoverySealEnv(),
        fetchImpl: diverged.fetchImpl,
      }),
    ).rejects.toThrow("current main is not ahead of the merged source");
    expect(diverged.checks).toHaveLength(0);
  });

  test("fails closed before mutation when absent evidence has a preclaimed retention check", async () => {
    const fixture = recoverySealFixture({
      releaseHeadRef: null,
      release: null,
      retentionCheck: {
        id: 991,
        name: RELEASE_AUTOMATION_CONTRACT.checks.releaseHeadRetention,
        head_sha: headSha,
        status: "completed",
        conclusion: "success",
        external_id: "attacker-preclaim",
        app: RELEASE_AUTOMATION_CONTRACT.githubActionsApp,
      },
    });
    await expect(
      recoverReleaseHeadEvidence({
        env: recoverySealEnv(),
        fetchImpl: fixture.fetchImpl,
      }),
    ).rejects.toThrow("release head retention check exists without retained evidence");
    expect(fixture.requests.every((request) => request.method === "GET")).toBe(true);
  });

  test("does not normalize non-404 retained-evidence provider failures or mutate", async () => {
    for (const [fixtureOptions, message] of [
      [{ releaseHeadRef: null, release: null, tagLookupStatus: 500 }, "failed with HTTP 500"],
      [{ releaseHeadRef: null, release: null, releaseLookupStatus: 503 }, "failed with HTTP 503"],
    ] as const) {
      const fixture = recoverySealFixture(fixtureOptions);
      await expect(
        recoverReleaseHeadEvidence({
          env: recoverySealEnv(),
          fetchImpl: fixture.fetchImpl,
        }),
      ).rejects.toThrow(message);
      expect(fixture.checks).toHaveLength(0);
      expect(fixture.requests.every((request) => request.method === "GET")).toBe(true);
    }
  });

  test("does not take over a tag claimed after the clean absence fence", async () => {
    const fixture = recoverySealFixture({
      releaseHeadRef: null,
      release: null,
      refCreateStatus: 422,
    });
    await expect(
      recoverReleaseHeadEvidence({
        env: recoverySealEnv(),
        fetchImpl: fixture.fetchImpl,
      }),
    ).rejects.toThrow(
      "GitHub API GET /repos/Cloudgeni-ai/opengeni/git/ref/tags/opengeni-release-head-cccccccccccccccccccccccccccccccccccccccc failed with HTTP 404",
    );
    expect(fixture.checks).toHaveLength(0);
    expect(
      fixture.requests.filter((request) => request.method !== "GET").map((request) => request.path),
    ).toEqual([`/repos/${RELEASE_AUTOMATION_CONTRACT.repository}/git/refs`]);
  });
});

function checksFixture(
  options: {
    concurrentRetentionRace?: boolean;
    merged?: boolean;
    mergedTreeSha?: string;
    missingVersionBranch?: boolean;
    releaseHeadSha?: string;
    release?: Record<string, unknown> | null;
  } = {},
) {
  const requests: RequestRecord[] = [];
  const checks: Array<Record<string, any>> = [];
  let releaseHeadRef: Record<string, any> | null = options.releaseHeadSha
    ? {
        ref: `refs/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`,
        object: { type: "commit", sha: options.releaseHeadSha },
      }
    : null;
  let release = options.release ?? null;
  let releaseControllerRef: Record<string, any> | null = null;
  let releaseController: Record<string, any> | null = null;
  let nextId = 700;
  const prefix = `/repos/${RELEASE_AUTOMATION_CONTRACT.repository}`;
  const releaseHeadTag = `${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`;
  const releaseControllerTag = `${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${baseSha}`;
  async function fetchImpl(input: string | URL | Request, init?: RequestInit) {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({
      method,
      path: url.pathname,
      query: url.searchParams,
      body,
    });
    if (method === "GET" && url.pathname === `${prefix}/git/ref/heads/main`)
      return response(mainRef());
    if (method === "GET" && url.pathname === `${prefix}/pulls/${pullNumber}`)
      return response(options.merged ? mergedVersionPull() : versionPull());
    if (method === "GET" && url.pathname === `${prefix}/git/ref/heads/changeset-release/main`)
      return options.missingVersionBranch
        ? response({ message: "missing version branch" }, 404)
        : response({
            ref: "refs/heads/changeset-release/main",
            object: { type: "commit", sha: headSha },
          });
    if (method === "GET" && url.pathname === `${prefix}/git/commits/${headSha}`)
      return response({
        sha: headSha,
        tree: { sha: headTreeSha },
        parents: [{ sha: baseSha }],
      });
    if (method === "GET" && url.pathname === `${prefix}/git/commits/${mergeSha}`)
      return response({
        sha: mergeSha,
        tree: { sha: options.mergedTreeSha ?? headTreeSha },
        parents: [{ sha: baseSha }],
      });
    if (method === "GET" && url.pathname === `${prefix}/git/ref/tags/${releaseHeadTag}`)
      return releaseHeadRef === null
        ? response({ message: "missing release head ref" }, 404)
        : response(releaseHeadRef);
    if (method === "GET" && url.pathname === `${prefix}/git/ref/tags/${releaseControllerTag}`)
      return releaseControllerRef === null
        ? response({ message: "missing release controller ref" }, 404)
        : response(releaseControllerRef);
    if (method === "POST" && url.pathname === `${prefix}/git/refs`) {
      const created = {
        ref: body?.ref,
        object: { type: "commit", sha: body?.sha },
      };
      if (body?.ref === `refs/tags/${releaseControllerTag}`) releaseControllerRef = created;
      else releaseHeadRef = created;
      return options.concurrentRetentionRace
        ? response({ message: "Reference already exists" }, 422)
        : response(created, 201);
    }
    if (method === "GET" && url.pathname === `${prefix}/releases/tags/${releaseHeadTag}`) {
      const currentRelease = options.release ?? release;
      return currentRelease === null
        ? response({ message: "missing release head release" }, 404)
        : response(currentRelease);
    }
    if (method === "GET" && url.pathname === `${prefix}/releases/tags/${releaseControllerTag}`) {
      return releaseController === null
        ? response({ message: "missing immutable controller release" }, 404)
        : response(releaseController);
    }
    if (method === "POST" && url.pathname === `${prefix}/releases`) {
      const created = releaseHeadRelease(
        body?.tag_name === releaseControllerTag ? baseSha : headSha,
      );
      if (body?.tag_name === releaseControllerTag) releaseController = created;
      else release = created;
      return options.concurrentRetentionRace
        ? response({ message: "Release already exists" }, 422)
        : response(created, 201);
    }
    if (method === "GET" && url.pathname === `${prefix}/commits/${headSha}/check-runs`)
      return response({
        total_count: checks.length,
        check_runs: checks.filter((check) => check.name === url.searchParams.get("check_name")),
      });
    if (method === "POST" && url.pathname === `${prefix}/check-runs`) {
      const check = {
        ...body,
        id: nextId++,
        app: RELEASE_AUTOMATION_CONTRACT.githubActionsApp,
      };
      checks.push(check);
      return response(check, 201);
    }
    const checkMatch = url.pathname.match(new RegExp(`^${prefix}/check-runs/(\\d+)$`));
    if (method === "PATCH" && checkMatch) {
      const check = checks.find((candidate) => candidate.id === Number(checkMatch[1]));
      if (!check) return response({ message: "missing check" }, 404);
      Object.assign(check, body);
      return response(check);
    }
    return response({ message: `unexpected ${method} ${url.pathname}` }, 404);
  }
  return { checks, fetchImpl, requests };
}

test("exact-head check markers update idempotently instead of duplicating", async () => {
  const fixture = checksFixture();
  const options = {
    env: automationCiEnv(),
    fetchImpl: fixture.fetchImpl,
    now: () => new Date("2026-07-23T12:00:00Z"),
  };
  const first = await beginVersionPrChecks(options);
  await beginVersionPrChecks(options);
  expect(first.releaseController).toEqual({
    name: `${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${baseSha}`,
    ref: `refs/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${baseSha}`,
    sha: baseSha,
  });
  expect(first.releaseControllerRelease).toEqual(
    expect.objectContaining({
      tagName: `${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${baseSha}`,
      immutable: true,
    }),
  );
  expect(fixture.checks).toHaveLength(3);
  expect(new Set(fixture.checks.map((check) => check.external_id)).size).toBe(3);
  expect(
    fixture.checks.find(
      (check) => check.name === RELEASE_AUTOMATION_CONTRACT.checks.releaseHeadRetention,
    )?.external_id,
  ).toMatch(
    new RegExp(
      `^opengeni:release-automation:release-head-retention:v2:` +
        `pr:${pullNumber}:head:${headSha}:release-sha256:[0-9a-f]{64}$`,
    ),
  );
  expect(
    fixture.checks.every(
      (check) => check.head_sha === headSha && check.external_id.includes(`head:${headSha}`),
    ),
  ).toBe(true);
  expect(
    fixture.requests.filter(
      (request) => request.method === "POST" && request.path.endsWith("/git/refs"),
    ),
  ).toHaveLength(2);
  expect(
    fixture.requests.filter(
      (request) => request.method === "POST" && request.path.endsWith("/check-runs"),
    ),
  ).toHaveLength(3);
  expect(fixture.requests.filter((request) => request.method === "PATCH")).toHaveLength(3);
});

test("exact-head retention accepts concurrent creation of the same immutable evidence", async () => {
  const fixture = checksFixture({ concurrentRetentionRace: true });
  const result = await beginVersionPrChecks({
    env: automationCiEnv(),
    fetchImpl: fixture.fetchImpl,
    now: () => new Date("2026-07-23T12:00:00Z"),
  });

  expect(result.releaseHead.sha).toBe(headSha);
  expect(result.releaseController.sha).toBe(baseSha);
  expect(result.releaseHeadRelease).toMatchObject({
    immutable: true,
    tagName: expect.any(String),
  });
  expect(result.releaseControllerRelease).toMatchObject({
    immutable: true,
    tagName: expect.any(String),
  });
});

test("exact-head check completion succeeds while the Version PR remains unchanged", async () => {
  const fixture = checksFixture();
  const options = {
    env: automationCiEnv(),
    fetchImpl: fixture.fetchImpl,
    now: () => new Date("2026-08-09T06:00:00Z"),
  };
  await beginVersionPrChecks(options);
  await completeVersionPrChecks({
    ...options,
    kind: "automation-ci",
    conclusion: "success",
  });
  expect(
    fixture.checks.find((check) => check.name === RELEASE_AUTOMATION_CONTRACT.checks.automationCi),
  ).toMatchObject({ status: "completed", conclusion: "success" });
  expect(fixture.requests.some((request) => request.path.endsWith("/git/ref/heads/main"))).toBe(
    false,
  );
});

test("exact-head check completion accepts an exact-tree merge after branch deletion", async () => {
  const fixtureOptions = { merged: false, missingVersionBranch: false };
  const fixture = checksFixture(fixtureOptions);
  const options = {
    env: automationCiEnv(),
    fetchImpl: fixture.fetchImpl,
    now: () => new Date("2026-08-09T06:11:17Z"),
  };
  await beginVersionPrChecks(options);
  fixtureOptions.merged = true;
  fixtureOptions.missingVersionBranch = true;

  await completeVersionPrChecks({
    ...options,
    kind: "automation-ci",
    conclusion: "success",
  });

  expect(
    fixture.checks.find((check) => check.name === RELEASE_AUTOMATION_CONTRACT.checks.automationCi),
  ).toMatchObject({ status: "completed", conclusion: "success" });
});

test("exact-head check completion rejects a merged tree that differs from the admitted head", async () => {
  const fixtureOptions = {
    merged: false,
    mergedTreeSha: "1".repeat(40),
    missingVersionBranch: false,
  };
  const fixture = checksFixture(fixtureOptions);
  const options = {
    env: automationCiEnv(),
    fetchImpl: fixture.fetchImpl,
    now: () => new Date("2026-08-09T06:11:17Z"),
  };
  await beginVersionPrChecks(options);
  fixtureOptions.merged = true;
  fixtureOptions.missingVersionBranch = true;

  await expect(
    completeVersionPrChecks({
      ...options,
      kind: "automation-ci",
      conclusion: "success",
    }),
  ).rejects.toThrow("merged Version commit tree differs from its exact head");
  expect(
    fixture.checks.find((check) => check.name === RELEASE_AUTOMATION_CONTRACT.checks.automationCi),
  ).toMatchObject({ status: "completed", conclusion: "failure" });
});

test("exact-head check creation rejects a conflicting retained release head", async () => {
  const fixture = checksFixture({ releaseHeadSha: "9".repeat(40) });
  await expect(
    beginVersionPrChecks({
      env: automationCiEnv(),
      fetchImpl: fixture.fetchImpl,
    }),
  ).rejects.toThrow("release head evidence ref points to another commit");
  expect(fixture.checks).toHaveLength(0);
});

test("exact-head check creation rejects a mutable retained-head release", async () => {
  const fixture = checksFixture({
    releaseHeadSha: headSha,
    release: { ...releaseHeadRelease(), immutable: false },
  });
  await expect(
    beginVersionPrChecks({
      env: automationCiEnv(),
      fetchImpl: fixture.fetchImpl,
    }),
  ).rejects.toThrow("is not a published immutable prerelease");
  expect(fixture.checks).toHaveLength(0);
  expect(
    fixture.requests.some(
      (request) => request.method === "POST" && request.path.endsWith("/git/refs"),
    ),
  ).toBe(false);
});

test("release-head retention refuses to reuse or duplicate a changed immutable release", async () => {
  const fixtureOptions: { release: Record<string, unknown> | null } = {
    release: releaseHeadRelease(),
  };
  const fixture = checksFixture(fixtureOptions);
  await beginVersionPrChecks({
    env: automationCiEnv(),
    fetchImpl: fixture.fetchImpl,
  });
  fixtureOptions.release = {
    ...releaseHeadRelease(),
    published_at: "2026-07-27T03:00:00.000Z",
  };

  await expect(
    beginVersionPrChecks({
      env: automationCiEnv(),
      fetchImpl: fixture.fetchImpl,
    }),
  ).rejects.toThrow("conflicts with the exact idempotency identity");
  expect(
    fixture.checks.filter(
      (check) => check.name === RELEASE_AUTOMATION_CONTRACT.checks.releaseHeadRetention,
    ),
  ).toHaveLength(1);
});

function approvalEnv(overrides: Record<string, string> = {}) {
  return {
    GITHUB_API_URL: RELEASE_AUTOMATION_CONTRACT.apiUrl,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REPOSITORY: RELEASE_AUTOMATION_CONTRACT.repository,
    GITHUB_SERVER_URL: RELEASE_AUTOMATION_CONTRACT.serverUrl,
    GITHUB_REF: `refs/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${controllerSha}`,
    GITHUB_SHA: controllerSha,
    GITHUB_TOKEN: "fixture-token",
    GITHUB_WORKFLOW_SHA: controllerSha,
    RELEASE_CONTROLLER_SHA: controllerSha,
    SOURCE_SHA: mergeSha,
    ...overrides,
  };
}

function approvalFixture(
  options: {
    mergeMethod?:
      | "merge"
      | "squash"
      | "rebase"
      | "single"
      | "moving-main-squash"
      | "moving-main-merge";
    associatedPullCount?: number;
    authorId?: number;
    pullState?: string;
    merged?: boolean;
    mergeCommitSha?: string;
    pullHeadSha?: string;
    sourceTreeSha?: string;
    controllerSha?: string;
    controllerTreeSha?: string;
    controllerRefSha?: string | null;
    controllerRelease?: Record<string, unknown> | null;
    initialMainSha?: string;
    terminalMainSha?: string;
    sourceAncestorMainShas?: string[];
    sourceAncestorTotalCommitsByMainSha?: Record<string, number | null>;
    controllerAncestorMainShas?: string[];
    controllerAncestorTotalCommitsByMainSha?: Record<string, number | null>;
    reviewCommit?: string;
    reviewState?: string;
    reviewTime?: string;
    reviewBody?: string;
    requestedReview?: boolean;
    requestedReviewer?: Record<string, unknown>;
    reviewer?: Record<string, unknown>;
    reviewDetailReviewer?: Record<string, unknown>;
    reviewerLoginSnapshot?: string;
    author?: Record<string, unknown>;
    merger?: Record<string, unknown>;
    headChecks?: Array<Record<string, unknown>>;
    sourceChecks?: Array<Record<string, unknown>>;
    historicalHeadChecks?: Array<Record<string, unknown>>;
    historicalSourceChecks?: Array<Record<string, unknown>>;
    sourceRun?: Record<string, unknown>;
    otherSourceRuns?: Record<string, Record<string, unknown>>;
    sourceAttemptJobs?: Array<Record<string, unknown>>;
    releaseHeadRefSha?: string | null;
    release?: Record<string, unknown> | null;
    reviewedBaseSha?: string;
    discontinuousCompare?: boolean;
    mergeEvent?: Record<string, unknown> | null;
    mergeEventTimestamp?: string;
    movingMainOverlap?: boolean;
    movingMainSourceExtra?: boolean;
    movingMainEmptyLanding?: boolean;
    movingMainTreeTruncated?: "parent" | "source";
    movingMainParentRetainsBase?: boolean;
    patchComparisonWrongHead?: boolean;
    pullCommitCount?: number;
    hotfix?: boolean;
    hotfixHeadRef?: string;
    productionSha?: string;
    reviews?: Array<Record<string, unknown>>;
  } = {},
) {
  const requests: RequestRecord[] = [];
  const prefix = `/repos/${RELEASE_AUTOMATION_CONTRACT.repository}`;
  const mergeMethod = options.mergeMethod ?? "merge";
  const pullHeadSha = options.pullHeadSha ?? headSha;
  const reviewedBaseSha = options.reviewedBaseSha ?? baseSha;
  const retainedControllerSha = options.controllerSha ?? controllerSha;
  const pullCommitCount =
    options.pullCommitCount ??
    (mergeMethod === "single" || mergeMethod === "moving-main-squash" ? 1 : 2);
  const sourceParents =
    mergeMethod === "merge"
      ? [{ sha: baseSha }, { sha: pullHeadSha }]
      : mergeMethod === "rebase"
        ? [{ sha: rebasedFirstSha }]
        : mergeMethod === "moving-main-merge"
          ? [{ sha: movingMainParentSha }, { sha: pullHeadSha }]
          : mergeMethod === "moving-main-squash"
            ? [{ sha: movingMainParentSha }]
            : [{ sha: baseSha }];
  const author =
    options.author ??
    (options.authorId === RELEASE_AUTOMATION_CONTRACT.releaseApprover.id ||
    (options.reviewState === "COMMENTED" && options.authorId === undefined)
      ? RELEASE_AUTOMATION_CONTRACT.releaseApprover
      : {
          login: "release-bot",
          id: options.authorId ?? 41898282,
          type: "Bot",
        });
  const merger =
    options.merger ??
    (options.reviewState === "COMMENTED"
      ? RELEASE_AUTOMATION_CONTRACT.releaseApprover
      : { login: "merge-maintainer", id: 1234567, type: "User" });
  const artifact = {
    version: 3,
    kind: "opengeni-exact-head-release-review",
    repository: RELEASE_AUTOMATION_CONTRACT.repository,
    reviewedBaseSha: baseSha,
    reviewedHeadSha: pullHeadSha,
    reviewerLogin:
      options.reviewerLoginSnapshot ?? RELEASE_AUTOMATION_CONTRACT.releaseApprover.login,
    reviewProfile: "exact-head-maintainer-v1",
    verdict: "PASS",
  };
  const reviewBody =
    options.reviewBody ??
    `<!-- opengeni-exact-head-release-review:v3 -->\n\n\`\`\`json\n${JSON.stringify(artifact, null, 2)}\n\`\`\``;
  const review = {
    id: 9001,
    state: options.reviewState ?? "APPROVED",
    commit_id: options.reviewCommit ?? pullHeadSha,
    submitted_at: options.reviewTime ?? "2026-07-23T11:59:00Z",
    author_association: "MEMBER",
    html_url:
      `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}` +
      `/pull/${pullNumber}#pullrequestreview-9001`,
    body: reviewBody,
    user: options.reviewer ?? RELEASE_AUTOMATION_CONTRACT.releaseApprover,
  };
  const successfulCheck = (name: string, sha: string) => ({
    name,
    head_sha: sha,
    status: "completed",
    conclusion: "success",
    app: RELEASE_AUTOMATION_CONTRACT.githubActionsApp,
  });
  const mergeEvent =
    options.mergeEvent === null
      ? []
      : [
          options.mergeEvent ?? {
            id: 7001,
            node_id: "ME_fixture",
            url: `${RELEASE_AUTOMATION_CONTRACT.apiUrl}${prefix}/issues/events/7001`,
            event: "merged",
            actor: merger,
            commit_id: mergeSha,
            commit_url: `${RELEASE_AUTOMATION_CONTRACT.apiUrl}${prefix}/commits/${mergeSha}`,
            created_at: options.mergeEventTimestamp ?? "2026-07-23T12:00:00Z",
          },
        ];
  let mainReads = 0;
  async function fetchImpl(input: string | URL | Request, init?: RequestInit) {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    requests.push({ method, path: url.pathname, query: url.searchParams });
    if (method === "GET" && url.pathname === `${prefix}/git/ref/heads/production`) {
      return response({
        ref: "refs/heads/production",
        object: { type: "commit", sha: options.productionSha ?? mergeSha },
      });
    }
    if (method === "GET" && url.pathname === `${prefix}/git/ref/heads/main`) {
      mainReads += 1;
      return response(
        mainRef(
          mainReads === 1
            ? (options.initialMainSha ?? mergeSha)
            : (options.terminalMainSha ?? mergeSha),
        ),
      );
    }
    if (method === "GET" && url.pathname === prefix) return response(repository());
    if (method === "GET" && url.pathname === `${prefix}/git/commits/${mergeSha}`)
      return response({
        sha: mergeSha,
        tree: {
          sha:
            options.sourceTreeSha ??
            (mergeMethod.startsWith("moving-main-") ? movingMainSourceTreeSha : headTreeSha),
        },
        parents: sourceParents,
      });
    if (method === "GET" && url.pathname === `${prefix}/git/commits/${baseSha}`)
      return response({
        sha: baseSha,
        tree: { sha: baseTreeSha },
        parents: [{ sha: "1".repeat(40) }],
      });
    if (method === "GET" && url.pathname === `${prefix}/git/commits/${retainedControllerSha}`)
      return response({
        sha: retainedControllerSha,
        tree: { sha: options.controllerTreeSha ?? baseTreeSha },
        parents: [{ sha: "3".repeat(40) }],
      });
    if (method === "GET" && url.pathname === `${prefix}/git/commits/${pullHeadSha}`)
      return response({
        sha: pullHeadSha,
        tree: { sha: headTreeSha },
        parents: [{ sha: baseSha }],
      });
    if (method === "GET" && url.pathname === `${prefix}/git/commits/${movingMainParentSha}`)
      return response({
        sha: movingMainParentSha,
        tree: { sha: movingMainParentTreeSha },
        parents: [{ sha: baseSha }],
      });
    if (method === "GET" && url.pathname === `${prefix}/commits/${mergeSha}/pulls`)
      return response(
        Array.from({ length: options.associatedPullCount ?? 1 }, (_, index) => ({
          number: pullNumber + index,
          merge_commit_sha: options.mergeCommitSha ?? mergeSha,
          base: { sha: reviewedBaseSha },
          head: { sha: pullHeadSha },
        })),
      );
    if (method === "GET" && url.pathname === `${prefix}/pulls/${pullNumber}`)
      return response({
        number: pullNumber,
        html_url: `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}/pull/${pullNumber}`,
        state: options.pullState ?? "closed",
        merged: options.merged ?? true,
        merge_commit_sha: options.mergeCommitSha ?? mergeSha,
        merged_at: "2026-07-23T12:00:00Z",
        user: author,
        merged_by: merger,
        base: {
          ref: options.hotfix ? "production" : "main",
          sha: reviewedBaseSha,
          repo: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
        },
        head: {
          ref: options.hotfix
            ? (options.hotfixHeadRef ?? "hotfix/urgent-fix")
            : "changeset-release/main",
          sha: pullHeadSha,
          repo: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
        },
        commits: pullCommitCount,
        changed_files: 1,
        requested_reviewers: options.requestedReview
          ? [options.requestedReviewer ?? RELEASE_AUTOMATION_CONTRACT.releaseApprover]
          : [],
      });
    if (
      method === "GET" &&
      url.pathname === `${prefix}/compare/${reviewedBaseSha}...${pullHeadSha}`
    )
      return response({
        status: reviewedBaseSha === baseSha ? "ahead" : "diverged",
        base_commit: { sha: reviewedBaseSha },
        merge_base_commit: { sha: baseSha },
        ahead_by: pullCommitCount,
        behind_by: reviewedBaseSha === baseSha ? 0 : 1,
        total_commits: pullCommitCount,
        commits: [{ sha: options.patchComparisonWrongHead ? "0".repeat(40) : pullHeadSha }],
      });
    if (
      method === "GET" &&
      url.pathname === `${prefix}/compare/${baseSha}...${movingMainParentSha}`
    )
      return response(
        options.movingMainParentRetainsBase === false
          ? {
              status: "diverged",
              base_commit: { sha: baseSha },
              merge_base_commit: { sha: "8".repeat(40) },
              ahead_by: 1,
              behind_by: 1,
              total_commits: 1,
              commits: [{ sha: movingMainParentSha }],
            }
          : {
              status: "ahead",
              base_commit: { sha: baseSha },
              merge_base_commit: { sha: baseSha },
              ahead_by: 1,
              behind_by: 0,
              total_commits: 1,
              commits: [{ sha: movingMainParentSha, parents: [{ sha: baseSha }] }],
            },
      );
    if (method === "GET" && url.pathname === `${prefix}/pulls/${pullNumber}/files`)
      return response([{ filename: "package.json", status: "modified" }]);
    if (method === "GET" && url.pathname === `${prefix}/git/trees/${baseTreeSha}`)
      return response({
        sha: baseTreeSha,
        truncated: false,
        tree: [
          {
            path: "package.json",
            mode: "100644",
            type: "blob",
            sha: "1".repeat(40),
          },
        ],
      });
    if (method === "GET" && url.pathname === `${prefix}/git/trees/${headTreeSha}`)
      return response({
        sha: headTreeSha,
        truncated: false,
        tree: [
          {
            path: "package.json",
            mode: "100644",
            type: "blob",
            sha: "2".repeat(40),
          },
        ],
      });
    if (method === "GET" && url.pathname === `${prefix}/git/trees/${movingMainParentTreeSha}`)
      return response({
        sha: movingMainParentTreeSha,
        truncated: options.movingMainTreeTruncated === "parent",
        tree: [
          {
            path: "package.json",
            mode: "100644",
            type: "blob",
            sha: options.movingMainOverlap ? "8".repeat(40) : "1".repeat(40),
          },
          {
            path: "main.txt",
            mode: "100644",
            type: "blob",
            sha: movingMainOnlyBlobSha,
          },
        ],
      });
    if (method === "GET" && url.pathname === `${prefix}/git/trees/${movingMainSourceTreeSha}`)
      return response({
        sha: movingMainSourceTreeSha,
        truncated: options.movingMainTreeTruncated === "source",
        tree: [
          {
            path: "package.json",
            mode: "100644",
            type: "blob",
            sha: options.movingMainEmptyLanding ? "1".repeat(40) : "2".repeat(40),
          },
          {
            path: "main.txt",
            mode: "100644",
            type: "blob",
            sha: movingMainOnlyBlobSha,
          },
          ...(options.movingMainSourceExtra
            ? [
                {
                  path: "unreviewed.txt",
                  mode: "100644",
                  type: "blob",
                  sha: "9".repeat(40),
                },
              ]
            : []),
        ],
      });
    if (method === "GET" && url.pathname === `${prefix}/issues/${pullNumber}/timeline`)
      return response(mergeEvent);
    if (method === "GET" && url.pathname === `${prefix}/compare/${baseSha}...${mergeSha}`) {
      const commits =
        mergeMethod === "rebase"
          ? [
              { sha: rebasedFirstSha, parents: [{ sha: baseSha }] },
              {
                sha: mergeSha,
                parents: [
                  {
                    sha: options.discontinuousCompare ? baseSha : rebasedFirstSha,
                  },
                ],
              },
            ]
          : [{ sha: mergeSha, parents: [{ sha: baseSha }] }];
      return response({
        status: "ahead",
        base_commit: { sha: baseSha },
        merge_base_commit: { sha: baseSha },
        ahead_by: commits.length,
        behind_by: 0,
        total_commits: commits.length,
        commits,
      });
    }
    const sourceMainComparisonPrefix = `${prefix}/compare/${mergeSha}...`;
    if (method === "GET" && url.pathname.startsWith(sourceMainComparisonPrefix)) {
      const observedMainSha = url.pathname.slice(sourceMainComparisonPrefix.length);
      const retained = options.sourceAncestorMainShas?.includes(observedMainSha) ?? false;
      return response(
        retained
          ? {
              status: "ahead",
              base_commit: { sha: mergeSha },
              merge_base_commit: { sha: mergeSha },
              ahead_by: 1,
              behind_by: 0,
              total_commits: Object.prototype.hasOwnProperty.call(
                options.sourceAncestorTotalCommitsByMainSha ?? {},
                observedMainSha,
              )
                ? options.sourceAncestorTotalCommitsByMainSha?.[observedMainSha]
                : 1,
              commits: [{ sha: observedMainSha, parents: [{ sha: mergeSha }] }],
            }
          : {
              status: "diverged",
              base_commit: { sha: mergeSha },
              merge_base_commit: { sha: "6".repeat(40) },
              ahead_by: 1,
              behind_by: 1,
              total_commits: 1,
              commits: [{ sha: observedMainSha, parents: [{ sha: "6".repeat(40) }] }],
            },
      );
    }
    const controllerMainComparisonPrefix = `${prefix}/compare/${retainedControllerSha}...`;
    if (
      options.controllerSha !== undefined &&
      method === "GET" &&
      url.pathname.startsWith(controllerMainComparisonPrefix)
    ) {
      const observedMainSha = url.pathname.slice(controllerMainComparisonPrefix.length);
      const retained = options.controllerAncestorMainShas?.includes(observedMainSha) ?? false;
      return response(
        retained
          ? {
              status: "ahead",
              base_commit: { sha: retainedControllerSha },
              merge_base_commit: { sha: retainedControllerSha },
              ahead_by: 1,
              behind_by: 0,
              total_commits: Object.prototype.hasOwnProperty.call(
                options.controllerAncestorTotalCommitsByMainSha ?? {},
                observedMainSha,
              )
                ? options.controllerAncestorTotalCommitsByMainSha?.[observedMainSha]
                : 1,
              commits: [{ sha: observedMainSha, parents: [{ sha: retainedControllerSha }] }],
            }
          : {
              status: "diverged",
              base_commit: { sha: retainedControllerSha },
              merge_base_commit: { sha: "6".repeat(40) },
              ahead_by: 1,
              behind_by: 1,
              total_commits: 1,
              commits: [{ sha: observedMainSha, parents: [{ sha: "6".repeat(40) }] }],
            },
      );
    }
    if (method === "GET" && url.pathname === `${prefix}/pulls/${pullNumber}/reviews`)
      return response(options.reviews ?? [review]);
    if (method === "GET" && url.pathname === `${prefix}/pulls/${pullNumber}/reviews/9001`)
      return response({
        ...review,
        user: options.reviewDetailReviewer ?? review.user,
      });
    if (method === "GET" && url.pathname === `${prefix}/actions/runs/${sourceCiRunId}`)
      return response(
        options.sourceRun ?? {
          id: sourceCiRunId,
          run_attempt: sourceCiRunAttempt,
          status: "completed",
          conclusion: "success",
          event: "push",
          path: RELEASE_AUTOMATION_CONTRACT.ciWorkflowPath,
          head_sha: mergeSha,
          head_branch: options.hotfix ? "production" : RELEASE_AUTOMATION_CONTRACT.defaultBranch,
          check_suite_id: sourceCiCheckSuiteId,
          html_url:
            `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}` +
            `/actions/runs/${sourceCiRunId}`,
          repository: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
          head_repository: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
        },
      );
    const otherSourceRunMatch = url.pathname.match(
      new RegExp(`^${prefix}/actions/runs/([1-9][0-9]*)$`),
    );
    if (method === "GET" && otherSourceRunMatch) {
      const otherRun = options.otherSourceRuns?.[otherSourceRunMatch[1]];
      if (otherRun) return response(otherRun);
    }
    if (
      method === "GET" &&
      url.pathname === `${prefix}/actions/runs/${sourceCiRunId}/attempts/${sourceCiRunAttempt}/jobs`
    )
      return response({
        total_count: (options.sourceAttemptJobs ?? []).length,
        jobs:
          options.sourceAttemptJobs ??
          RELEASE_AUTOMATION_CONTRACT.checks.requiredSource.map((name, index) =>
            sourceCiJob(name, index),
          ),
      });
    if (
      method === "GET" &&
      url.pathname ===
        `${prefix}/git/ref/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${retainedControllerSha}`
    ) {
      if (options.controllerRefSha === null)
        return response({ message: "missing controller ref" }, 404);
      return response({
        ref: `refs/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${retainedControllerSha}`,
        object: {
          type: "commit",
          sha: options.controllerRefSha ?? retainedControllerSha,
        },
      });
    }
    if (
      method === "GET" &&
      url.pathname ===
        `${prefix}/releases/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${retainedControllerSha}`
    )
      return options.controllerRelease === null
        ? response({ message: "missing controller release" }, 404)
        : response(options.controllerRelease ?? releaseHeadRelease(retainedControllerSha));
    if (
      method === "GET" &&
      url.pathname ===
        `${prefix}/git/ref/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${pullHeadSha}`
    ) {
      if (options.releaseHeadRefSha === null)
        return response({ message: "missing release head ref" }, 404);
      return response({
        ref: `refs/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${pullHeadSha}`,
        object: {
          type: "commit",
          sha: options.releaseHeadRefSha ?? pullHeadSha,
        },
      });
    }
    if (
      method === "GET" &&
      url.pathname ===
        `${prefix}/releases/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${pullHeadSha}`
    )
      return options.release === null
        ? response({ message: "missing release head release" }, 404)
        : response(options.release ?? releaseHeadRelease(pullHeadSha));
    if (method === "GET" && url.pathname === `${prefix}/commits/${pullHeadSha}/check-runs`)
      return response({
        check_runs: [
          ...(options.headChecks ?? [
            successfulCheck(RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission, pullHeadSha),
          ]),
          ...(url.searchParams.get("filter") === "all" ? (options.historicalHeadChecks ?? []) : []),
        ],
      });
    if (method === "GET" && url.pathname === `${prefix}/commits/${mergeSha}/check-runs`)
      return response({
        check_runs: [
          ...(options.sourceChecks ??
            RELEASE_AUTOMATION_CONTRACT.checks.requiredSource.map((name, index) =>
              sourceCiCheck(name, index),
            )),
          ...(url.searchParams.get("filter") === "all"
            ? (options.historicalSourceChecks ?? [])
            : []),
        ],
      });
    return response({ message: `unexpected ${method} ${url.pathname}` }, 404);
  }
  return { fetchImpl, requests };
}

describe("release approval provenance", () => {
  describe("hotfix lane", () => {
    const hotfixMainSha = "ab".repeat(20);
    const hotfixEnv = (overrides: Record<string, string> = {}) =>
      approvalEnv({ RELEASE_LANE: "hotfix", ...overrides });
    const hotfixFixture = (options: Parameters<typeof approvalFixture>[0] = {}) =>
      approvalFixture({
        hotfix: true,
        controllerSha,
        initialMainSha: hotfixMainSha,
        terminalMainSha: hotfixMainSha,
        controllerAncestorMainShas: [hotfixMainSha],
        author: { login: "fix-author", id: 7001, type: "User" },
        ...options,
      });
    const reviewFrom = (
      id: number,
      state: string,
      user: Record<string, unknown>,
      commitId = headSha,
      association = "MEMBER",
    ) => ({
      id,
      state,
      author_association: association,
      commit_id: commitId,
      submitted_at: "2026-07-23T11:59:00Z",
      user,
    });
    const reviewer = { login: "second-pair", id: 7002, type: "User" };

    test("admits a hotfix whose production push CI skipped the workload image builds", async () => {
      // CI bakes images only on main and batch pushes; the hotfix candidate builds its own.
      const imageJob = "Workload image builds";
      const skipped = { status: "completed", conclusion: "skipped" };
      const fixture = hotfixFixture({
        sourceChecks: RELEASE_AUTOMATION_CONTRACT.checks.requiredSource.map((name, index) =>
          sourceCiCheck(name, index, name === imageJob ? skipped : {}),
        ),
        sourceAttemptJobs: RELEASE_AUTOMATION_CONTRACT.checks.requiredSource.map((name, index) =>
          sourceCiJob(name, index, name === imageJob ? skipped : {}),
        ),
      });
      const result = await verifyApprovedMerge({
        env: hotfixEnv(),
        fetchImpl: fixture.fetchImpl,
        logger: { log() {} },
      });
      expect(result.requiredSourceChecks.map((check: { name: string }) => check.name)).toEqual(
        RELEASE_AUTOMATION_CONTRACT.checks.hotfixRequiredSource,
      );

      const failedTests = hotfixFixture({
        sourceAttemptJobs: RELEASE_AUTOMATION_CONTRACT.checks.requiredSource.map((name, index) =>
          sourceCiJob(name, index, index === 0 ? { conclusion: "failure" } : {}),
        ),
      });
      await expect(
        verifyApprovedMerge({
          env: hotfixEnv(),
          fetchImpl: failedTests.fetchImpl,
          logger: { log() {} },
        }),
      ).rejects.toThrow("did not complete successfully");
    });

    test("hotfix admission runs no lane=release candidate readiness check", async () => {
      const fixture = hotfixFixture({ releaseHeadRefSha: null, release: null });
      const admitted = await admitReleaseCandidateSource({
        env: hotfixEnv(),
        fetchImpl: fixture.fetchImpl,
        logger: { log() {} },
      });
      expect(admitted.readiness).toBeNull();
      expect(admitted.provenance).toEqual(
        await verifyApprovedMerge({
          env: hotfixEnv(),
          fetchImpl: hotfixFixture({ releaseHeadRefSha: null, release: null }).fetchImpl,
          logger: { log() {} },
        }),
      );
    });

    test("admits an approved hotfix/* PR merged into production without a Version or release-head tag", async () => {
      const fixture = hotfixFixture({ releaseHeadRefSha: null, release: null });
      const result = await verifyApprovedMerge({
        env: hotfixEnv(),
        fetchImpl: fixture.fetchImpl,
        logger: { log() {} },
      });
      expect(result).toEqual(
        expect.objectContaining({
          lane: "hotfix",
          sourceSha: mergeSha,
          pullRequestBase: "production",
          pullRequestHeadRef: "hotfix/urgent-fix",
          reviewedHeadSha: headSha,
          approval: expect.objectContaining({
            reviewerLogin: RELEASE_AUTOMATION_CONTRACT.releaseApprover.login,
            commitId: headSha,
          }),
        }),
      );
      expect(result).not.toHaveProperty("releaseHead");
      expect(fixture.requests.every((request) => request.method === "GET")).toBe(true);
    });

    test("refuses a hotfix without a non-author approval of the exact head", async () => {
      const author = { login: "fix-author", id: 7001, type: "User" };
      for (const reviews of [
        [],
        [reviewFrom(1, "APPROVED", author)],
        [reviewFrom(1, "APPROVED", reviewer, "0".repeat(40))],
        [reviewFrom(1, "COMMENTED", reviewer)],
        [reviewFrom(1, "APPROVED", reviewer, headSha, "NONE")],
        [reviewFrom(1, "APPROVED", reviewer, headSha, "CONTRIBUTOR")],
        [reviewFrom(1, "APPROVED", reviewer), reviewFrom(2, "DISMISSED", reviewer)],
      ]) {
        const fixture = hotfixFixture({ reviews });
        await expect(
          verifyApprovedMerge({
            env: hotfixEnv(),
            fetchImpl: fixture.fetchImpl,
            logger: { log() {} },
          }),
        ).rejects.toThrow("no approving review of its exact head");
      }
    });

    test("admits an unreviewed urgent hotfix only with review_after_merge and records it", async () => {
      const fixture = hotfixFixture({ reviews: [] });
      const result = await verifyApprovedMerge({
        env: hotfixEnv({ RELEASE_REVIEW_AFTER_MERGE: "true" }),
        fetchImpl: fixture.fetchImpl,
        logger: { log() {} },
      });
      expect(result).toEqual(
        expect.objectContaining({ lane: "hotfix", approval: null, reviewAfterMerge: true }),
      );
      const approved = hotfixFixture({ reviews: [reviewFrom(1, "APPROVED", reviewer)] });
      const reviewed = await verifyApprovedMerge({
        env: hotfixEnv({ RELEASE_REVIEW_AFTER_MERGE: "true" }),
        fetchImpl: approved.fetchImpl,
        logger: { log() {} },
      });
      expect(reviewed).toEqual(expect.objectContaining({ reviewAfterMerge: false }));
      expect(reviewed.approval).toEqual(expect.objectContaining({ reviewerLogin: "second-pair" }));
      const objected = hotfixFixture({ reviews: [reviewFrom(1, "CHANGES_REQUESTED", reviewer)] });
      await expect(
        verifyApprovedMerge({
          env: hotfixEnv({ RELEASE_REVIEW_AFTER_MERGE: "true" }),
          fetchImpl: objected.fetchImpl,
          logger: { log() {} },
        }),
      ).rejects.toThrow("outstanding change request");
      await expect(
        verifyApprovedMerge({
          env: approvalEnv({ RELEASE_REVIEW_AFTER_MERGE: "true" }),
          fetchImpl: fixture.fetchImpl,
          logger: { log() {} },
        }),
      ).rejects.toThrow("only valid for a hotfix");
      await expect(
        verifyApprovedMerge({
          env: hotfixEnv({ RELEASE_REVIEW_AFTER_MERGE: "yes" }),
          fetchImpl: fixture.fetchImpl,
          logger: { log() {} },
        }),
      ).rejects.toThrow("must be true or false");
    });

    test("admits a hotfix built onto the released source only as exactly its reviewed patch", async () => {
      const releasedSha = "c1".repeat(20);
      const releasedTreeSha = "c2".repeat(20);
      const derivedSha = "d1".repeat(20);
      const derivedTreeSha = "d2".repeat(20);
      const prefix = `/repos/${RELEASE_AUTOMATION_CONTRACT.repository}`;
      const blob = (sha: string) => [{ path: "package.json", mode: "100644", type: "blob", sha }];
      const bot = { id: 41898282, type: "Bot" };
      const run = (
        options: {
          releasedBlob?: string;
          derivedBlob?: string;
          parents?: string[];
          receipt?: boolean;
          releasedOnProduction?: boolean;
          releasedIsHotfixBuild?: boolean;
          receiptAuthor?: { id: number; type: string };
          linkHeadRef?: string;
          linkPatchBlob?: string;
        } = {},
      ) => {
        const fixture = hotfixFixture({
          reviews: [reviewFrom(1, "APPROVED", reviewer)],
        });
        const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(String(input));
          if ((init?.method ?? "GET") === "GET") {
            if (url.pathname === `${prefix}/git/commits/${derivedSha}`) {
              return response({
                sha: derivedSha,
                tree: { sha: derivedTreeSha },
                parents: (options.parents ?? [releasedSha]).map((sha) => ({ sha })),
              });
            }
            if (url.pathname === `${prefix}/git/commits/${releasedSha}`) {
              return response({
                sha: releasedSha,
                tree: { sha: releasedTreeSha },
                parents: [{ sha: "c3".repeat(20) }],
                message: options.releasedIsHotfixBuild ? "Hotfix\n\nHotfix-PR: 8001\n" : "Release",
              });
            }
            if (url.pathname === `${prefix}/compare/${"c3".repeat(20)}...${mergeSha}`) {
              return response({
                status: "ahead",
                base_commit: { sha: "c3".repeat(20) },
                merge_base_commit: { sha: "c3".repeat(20) },
              });
            }
            if (url.pathname === `${prefix}/releases/tags/opengeni-candidate-${"c3".repeat(20)}`) {
              return response({ id: 2, author: options.receiptAuthor ?? bot });
            }
            // The earlier hotfix build c1 is exactly Hotfix-PR #8001's reviewed patch.
            if (url.pathname === `${prefix}/pulls/8001`) {
              return response({
                number: 8001,
                merged: true,
                merge_commit_sha: "e5".repeat(20),
                base: { ref: "production", sha: "e1".repeat(20) },
                head: {
                  ref: options.linkHeadRef ?? "hotfix/earlier",
                  sha: "e2".repeat(20),
                  repo: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
                },
              });
            }
            if (url.pathname === `${prefix}/compare/${"e1".repeat(20)}...${"e2".repeat(20)}`) {
              return response({
                base_commit: { sha: "e1".repeat(20) },
                merge_base_commit: { sha: "e1".repeat(20) },
                commits: [{ sha: "e2".repeat(20) }],
              });
            }
            if (url.pathname === `${prefix}/compare/${"e5".repeat(20)}...${mergeSha}`) {
              return response({
                status: "ahead",
                base_commit: { sha: "e5".repeat(20) },
                merge_base_commit: { sha: "e5".repeat(20) },
                ahead_by: 2,
                behind_by: 0,
                total_commits: 2,
              });
            }
            for (const [sha, treeSha] of [
              ["e1", "e3"],
              ["e2", "e4"],
              ["c3", "c4"],
            ]) {
              if (url.pathname === `${prefix}/git/commits/${sha.repeat(20)}`) {
                return response({
                  sha: sha.repeat(20),
                  tree: { sha: treeSha.repeat(20) },
                  parents: [{ sha: "f0".repeat(20) }],
                });
              }
            }
            for (const [treeSha, blobSha] of [
              ["e3", "7".repeat(40)],
              ["e4", options.linkPatchBlob ?? options.releasedBlob ?? "1".repeat(40)],
              ["c4", "7".repeat(40)],
            ]) {
              if (url.pathname === `${prefix}/git/trees/${treeSha.repeat(20)}`) {
                return response({ sha: treeSha.repeat(20), truncated: false, tree: blob(blobSha) });
              }
            }
            if (url.pathname === `${prefix}/git/trees/${releasedTreeSha}`) {
              return response({
                sha: releasedTreeSha,
                truncated: false,
                tree: blob(options.releasedBlob ?? "1".repeat(40)),
              });
            }
            if (url.pathname === `${prefix}/git/trees/${derivedTreeSha}`) {
              return response({
                sha: derivedTreeSha,
                truncated: false,
                tree: blob(options.derivedBlob ?? "2".repeat(40)),
              });
            }
            if (url.pathname === `${prefix}/compare/${releasedSha}...${mergeSha}`) {
              return response(
                options.releasedOnProduction === false
                  ? {
                      status: "diverged",
                      base_commit: { sha: releasedSha },
                      merge_base_commit: { sha: "6".repeat(40) },
                      ahead_by: 1,
                      behind_by: 1,
                      total_commits: 1,
                    }
                  : {
                      status: "ahead",
                      base_commit: { sha: releasedSha },
                      merge_base_commit: { sha: releasedSha },
                      ahead_by: 3,
                      behind_by: 0,
                      total_commits: 3,
                    },
              );
            }
            if (url.pathname === `${prefix}/releases/tags/opengeni-candidate-${releasedSha}`) {
              return options.receipt === false
                ? response({ message: "Not Found" }, 404)
                : response({
                    id: 1,
                    tag_name: `opengeni-candidate-${releasedSha}`,
                    author: options.receiptAuthor ?? bot,
                  });
            }
          }
          return fixture.fetchImpl(input, init);
        };
        return verifyApprovedMerge({
          env: hotfixEnv({ SOURCE_SHA: derivedSha, RELEASE_PROVENANCE_SHA: mergeSha }),
          fetchImpl,
          logger: { log() {} },
        });
      };

      const result = await run();
      // A second hotfix onto a live hotfix build: the chain reaches production.
      await expect(
        run({ releasedOnProduction: false, releasedIsHotfixBuild: true }),
      ).resolves.toEqual(expect.objectContaining({ sourceSha: derivedSha }));
      expect(result).toEqual(
        expect.objectContaining({
          lane: "hotfix",
          sourceSha: derivedSha,
          sourceTreeSha: derivedTreeSha,
          sourceParents: [releasedSha],
          pullRequestHeadRef: "hotfix/urgent-fix",
          hotfixOntoRelease: expect.objectContaining({ mergeSha, releasedSourceSha: releasedSha }),
        }),
      );
      for (const [options, message] of [
        [{ derivedBlob: "3".repeat(40) }, "not exactly the reviewed hotfix patch"],
        [{ releasedBlob: "4".repeat(40) }, "not exactly the reviewed hotfix patch"],
        [{ parents: [releasedSha, mergeSha] }, "exactly one parent"],
        [{ receipt: false }, "has no release candidate receipt"],
        [{ releasedOnProduction: false }, "is not in protected production ancestry"],
        [{ receiptAuthor: { id: 7002, type: "User" } }, "not created by the release-candidate"],
        [
          { releasedOnProduction: false, releasedIsHotfixBuild: true, linkHeadRef: "feature/x" },
          "which is not a merged hotfix/* PR",
        ],
        [
          {
            releasedOnProduction: false,
            releasedIsHotfixBuild: true,
            linkPatchBlob: "9".repeat(40),
          },
          "is not exactly the reviewed patch of Hotfix-PR #8001",
        ],
      ] as const) {
        await expect(run(options)).rejects.toThrow(message);
      }
    });

    test("ignores a change request from someone without write access", async () => {
      const outsider = { login: "drive-by", id: 7004, type: "User" };
      const fixture = hotfixFixture({
        reviews: [
          reviewFrom(1, "APPROVED", reviewer),
          reviewFrom(2, "CHANGES_REQUESTED", outsider, headSha, "NONE"),
        ],
      });
      const result = await verifyApprovedMerge({
        env: hotfixEnv(),
        fetchImpl: fixture.fetchImpl,
        logger: { log() {} },
      });
      expect(result.approval).toEqual(expect.objectContaining({ reviewerLogin: "second-pair" }));
    });

    test("refuses a hotfix with an outstanding change request", async () => {
      const other = { login: "third-pair", id: 7003, type: "User" };
      const fixture = hotfixFixture({
        reviews: [reviewFrom(1, "APPROVED", reviewer), reviewFrom(2, "CHANGES_REQUESTED", other)],
      });
      await expect(
        verifyApprovedMerge({
          env: hotfixEnv(),
          fetchImpl: fixture.fetchImpl,
          logger: { log() {} },
        }),
      ).rejects.toThrow("outstanding change request");
    });

    test("refuses a PR into main, a non-hotfix head and a source outside production", async () => {
      const mainPull = approvalFixture({
        controllerSha,
        initialMainSha: hotfixMainSha,
        terminalMainSha: hotfixMainSha,
        controllerAncestorMainShas: [hotfixMainSha],
      });
      await expect(
        verifyApprovedMerge({
          env: hotfixEnv(),
          fetchImpl: mainPull.fetchImpl,
          logger: { log() {} },
        }),
      ).rejects.toThrow("pull-request base changed");
      const featureHead = hotfixFixture({ hotfixHeadRef: "feature/fix" });
      await expect(
        verifyApprovedMerge({
          env: hotfixEnv(),
          fetchImpl: featureHead.fetchImpl,
          logger: { log() {} },
        }),
      ).rejects.toThrow("not a hotfix/* branch");
      const diverged = hotfixFixture({ productionSha: "cd".repeat(20) });
      await expect(
        verifyApprovedMerge({
          env: hotfixEnv(),
          fetchImpl: diverged.fetchImpl,
          logger: { log() {} },
        }),
      ).rejects.toThrow("initial production is not ahead of the hotfix source");
    });

    test("requires the production push CI run, not a main run", async () => {
      const fixture = hotfixFixture({
        sourceRun: {
          id: sourceCiRunId,
          run_attempt: sourceCiRunAttempt,
          status: "completed",
          conclusion: "success",
          event: "push",
          path: RELEASE_AUTOMATION_CONTRACT.ciWorkflowPath,
          head_sha: mergeSha,
          head_branch: "main",
          check_suite_id: sourceCiCheckSuiteId,
          repository: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
          head_repository: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
        },
      });
      await expect(
        verifyApprovedMerge({
          env: hotfixEnv(),
          fetchImpl: fixture.fetchImpl,
          logger: { log() {} },
        }),
      ).rejects.toThrow();
    });

    test("rejects an unknown lane and a hotfix provenance that is not on production", async () => {
      const fixture = hotfixFixture();
      await expect(
        verifyApprovedMerge({
          env: approvalEnv({ RELEASE_LANE: "fast" }),
          fetchImpl: fixture.fetchImpl,
          logger: { log() {} },
        }),
      ).rejects.toThrow("release lane is invalid");
      await expect(
        verifyApprovedMerge({
          env: hotfixEnv({ RELEASE_PROVENANCE_SHA: "ef".repeat(20) }),
          fetchImpl: fixture.fetchImpl,
          logger: { log() {} },
        }),
      ).rejects.toThrow("failed with HTTP 404");
    });
  });

  test("requires the workflow graph and dispatch ref to be the retained controller", async () => {
    const fixture = approvalFixture();
    await expect(
      verifyApprovedMerge({
        env: approvalEnv({ GITHUB_WORKFLOW_SHA: "9".repeat(40) }),
        fetchImpl: fixture.fetchImpl,
      }),
    ).rejects.toThrow("workflow definition differs from release controller SHA");
    await expect(
      verifyApprovedMerge({
        env: approvalEnv({ GITHUB_REF: "refs/heads/main" }),
        fetchImpl: fixture.fetchImpl,
      }),
    ).rejects.toThrow("not running from the retained controller ref");
  });

  // Runs 45666899348 and 45667018106 were dispatched from main.
  test("a dispatch from main says which ref to dispatch from instead", async () => {
    const fixture = approvalFixture();
    const tag = `${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${controllerSha}`;
    await expect(
      verifyApprovedMerge({
        env: approvalEnv({ GITHUB_REF: "refs/heads/main" }),
        fetchImpl: fixture.fetchImpl,
      }),
    ).rejects.toThrow(
      `not running from the retained controller ref; this run is refs/heads/main at ${controllerSha}. ` +
        `Dispatch release workflows with --ref ${tag}`,
    );
  });

  // A hotfix source is a production commit that main need not contain.
  test("a hotfix dispatch hint asks only for retained main code as the controller", async () => {
    const attempt = verifyApprovedMerge({
      env: approvalEnv({ GITHUB_REF: "refs/heads/main", RELEASE_LANE: "hotfix" }),
      fetchImpl: approvalFixture().fetchImpl,
    });
    await expect(attempt).rejects.toThrow(
      "controller_sha set to that same commit: a main commit retained by " +
        "retain-release-controller.yml (run retain-release-controller.yml on main first",
    );
    await expect(
      verifyApprovedMerge({
        env: approvalEnv({ GITHUB_REF: "refs/heads/main" }),
        fetchImpl: approvalFixture().fetchImpl,
      }),
    ).rejects.toThrow(
      "a main commit that already contains source_sha, retained by " +
        "retain-release-controller.yml",
    );
  });

  test("a dispatch from main also says which ref for another main tip", async () => {
    const fixture = approvalFixture();
    const tag = `${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${controllerSha}`;
    await expect(
      verifyApprovedMerge({
        env: approvalEnv({ GITHUB_REF: "refs/heads/main", GITHUB_SHA: currentMainSha }),
        fetchImpl: fixture.fetchImpl,
      }),
    ).rejects.toThrow(
      `dispatch ref differs from release controller SHA; this run is refs/heads/main at ${currentMainSha}. ` +
        `Dispatch release workflows with --ref ${tag}`,
    );
    expect(fixture.requests).toHaveLength(0);
  });

  // Run 45072907707: a pushed controller tag that retain-release-controller.yml
  // never retained failed with a bare HTTP 404.
  test("an unretained controller tag is refused with the retention step to run", async () => {
    const fixture = approvalFixture({ controllerRelease: null });
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: fixture.fetchImpl,
        logger: { log() {} },
      }),
    ).rejects.toThrow(
      `release controller ${controllerSha} has no immutable release for ` +
        `${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${controllerSha}, so ` +
        "retain-release-controller.yml never retained it",
    );
  });

  test("accepts a retained controller after the source on protected main ancestry", async () => {
    const retainedControllerSha = "4".repeat(40);
    const initialMainSha = "5".repeat(40);
    const terminalMainSha = "6".repeat(40);
    const fixture = approvalFixture({
      controllerSha: retainedControllerSha,
      controllerTreeSha: "7".repeat(40),
      initialMainSha,
      terminalMainSha,
      sourceAncestorMainShas: [retainedControllerSha, initialMainSha, terminalMainSha],
      controllerAncestorMainShas: [initialMainSha, terminalMainSha],
    });
    await expect(
      verifyApprovedMerge({
        env: approvalEnv({
          GITHUB_REF:
            `refs/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}` + retainedControllerSha,
          GITHUB_SHA: retainedControllerSha,
          GITHUB_WORKFLOW_SHA: retainedControllerSha,
          RELEASE_CONTROLLER_SHA: retainedControllerSha,
        }),
        fetchImpl: fixture.fetchImpl,
        logger: { log() {} },
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        controller: expect.objectContaining({
          sha: retainedControllerSha,
          treeSha: "7".repeat(40),
        }),
      }),
    );
  });

  test("rejects a retained controller outside the admitted source to protected main chain", async () => {
    const retainedControllerSha = "4".repeat(40);
    const initialMainSha = "5".repeat(40);
    const env = approvalEnv({
      GITHUB_REF:
        `refs/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}` + retainedControllerSha,
      GITHUB_SHA: retainedControllerSha,
      GITHUB_WORKFLOW_SHA: retainedControllerSha,
      RELEASE_CONTROLLER_SHA: retainedControllerSha,
    });
    await expect(
      verifyApprovedMerge({
        env,
        fetchImpl: approvalFixture({
          controllerSha: retainedControllerSha,
          initialMainSha,
          sourceAncestorMainShas: [initialMainSha],
        }).fetchImpl,
      }),
    ).rejects.toThrow("release controller is not ahead of the admitted source");
    // Run 45206621410 used the Version PR head as the controller.
    await expect(
      verifyApprovedMerge({
        env,
        fetchImpl: approvalFixture({
          controllerSha: retainedControllerSha,
          initialMainSha,
          sourceAncestorMainShas: [initialMainSha],
        }).fetchImpl,
      }),
    ).rejects.toThrow(
      "release controller is not ahead of the admitted source. Dispatch release workflows with " +
        `--ref ${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${retainedControllerSha} and ` +
        "controller_sha set to that same commit: a main commit that already contains source_sha",
    );

    await expect(
      verifyApprovedMerge({
        env,
        fetchImpl: approvalFixture({
          controllerSha: retainedControllerSha,
          initialMainSha,
          sourceAncestorMainShas: [retainedControllerSha, initialMainSha],
        }).fetchImpl,
      }),
    ).rejects.toThrow("initial release main is not ahead of the release controller");
  });

  test("requires immutable retained evidence for the workflow controller", async () => {
    const missing = approvalFixture({ controllerRefSha: null });
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: missing.fetchImpl,
        logger: { log() {} },
      }),
    ).rejects.toThrow("GitHub API GET");

    const mutable = approvalFixture({
      controllerRelease: {
        ...releaseHeadRelease(controllerSha),
        immutable: false,
      },
    });
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: mutable.fetchImpl,
        logger: { log() {} },
      }),
    ).rejects.toThrow("immutable");
  });

  test.each([
    ["merge", "merge"],
    ["squash", "squash"],
    ["rebase", "rebase"],
    ["single", "single-commit-squash-or-rebase"],
  ] as const)("accepts provider-proved %s provenance", async (fixtureMethod, expectedMethod) => {
    const fixture = approvalFixture({ mergeMethod: fixtureMethod });
    const result = await verifyApprovedMerge({
      env: approvalEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
      mergeMethod: "forged-caller-value",
    } as any);
    expect(result).toEqual(
      expect.objectContaining({
        version: 2,
        repository: RELEASE_AUTOMATION_CONTRACT.repository,
        sourceSha: mergeSha,
        sourceTreeSha: headTreeSha,
        controller: {
          sha: controllerSha,
          treeSha: baseTreeSha,
          release: expect.objectContaining({
            tagName: `${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${controllerSha}`,
            immutable: true,
          }),
        },
        pullRequestNumber: pullNumber,
        mergeMethod: expectedMethod,
        reviewedBaseSha: baseSha,
        reviewedBaseTreeSha: baseTreeSha,
        reviewedHeadSha: headSha,
        reviewedHeadTreeSha: headTreeSha,
        releaseHead: {
          name: `${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`,
          ref: `refs/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`,
          sha: headSha,
        },
        releaseHeadRelease: {
          id: releaseHeadReleaseId,
          tagName: `${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`,
          name: `${RELEASE_AUTOMATION_CONTRACT.releaseHeadReleaseNamePrefix}${headSha}`,
          immutable: true,
          draft: false,
          prerelease: true,
          authorId: RELEASE_AUTOMATION_CONTRACT.versionAuthor.id,
          authorLogin: RELEASE_AUTOMATION_CONTRACT.versionAuthor.login,
          authorType: RELEASE_AUTOMATION_CONTRACT.versionAuthor.type,
          publishedAt: "2026-07-27T02:00:00.000Z",
          url:
            `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}` +
            `/releases/tag/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${headSha}`,
        },
        sourceAdmission: {
          name: RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
          appSlug: "github-actions",
          appId: 15368,
        },
      }),
    );
    expect(result.requiredSourceChecks.map((check: { name: string }) => check.name)).toEqual([
      ...RELEASE_AUTOMATION_CONTRACT.checks.requiredSource,
    ]);
    expect(fixture.requests.every((request) => request.method === "GET")).toBe(true);
  });

  test.each(["moving-main-squash", "moving-main-merge"] as const)(
    "accepts the exact reviewed tree delta via %s onto disjoint moving main",
    async (mergeMethod) => {
      const retainedControllerSha = "89".repeat(20);
      const initialMainSha = "ab".repeat(20);
      const terminalMainSha = "cd".repeat(20);
      const fixture = approvalFixture({
        mergeMethod,
        controllerSha: retainedControllerSha,
        controllerTreeSha: "ef".repeat(20),
        initialMainSha,
        terminalMainSha,
        sourceAncestorMainShas: [retainedControllerSha, initialMainSha, terminalMainSha],
        controllerAncestorMainShas: [initialMainSha, terminalMainSha],
      });

      const result = await verifyApprovedMerge({
        env: approvalEnv({
          GITHUB_REF:
            `refs/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}` + retainedControllerSha,
          GITHUB_SHA: retainedControllerSha,
          GITHUB_WORKFLOW_SHA: retainedControllerSha,
          RELEASE_CONTROLLER_SHA: retainedControllerSha,
        }),
        fetchImpl: fixture.fetchImpl,
        logger: { log() {} },
      });

      expect(result).toMatchObject({
        sourceSha: mergeSha,
        sourceTreeSha: movingMainSourceTreeSha,
        mergeMethod: `provider-verified-${mergeMethod}`,
        sourceComposition: {
          type: "exact-reviewed-delta-on-moving-main",
          integrationBaseSha: movingMainParentSha,
          integrationBaseTreeSha: movingMainParentTreeSha,
          manifestSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
          pathCount: 1,
        },
      });
    },
  );

  // Acceptance with the landed commit's complete full-green evidence is proven
  // against real Git history in scripts/release/descendant-release-admission.test.ts.
  test.each([
    [
      "moving-main-squash without landed full-green evidence",
      { mergeMethod: "moving-main-squash" as const },
      `${RELEASE_AUTOMATION_CONTRACT.checks.fullGreenJobs[0]} check run is missing on ${mergeSha}`,
    ],
    [
      "moving-main-merge of a multi-commit head",
      { mergeMethod: "moving-main-merge" as const },
      "advanced-provider-base release head is not one generated commit on its patch base",
    ],
    [
      "a non-automation pull request",
      {
        mergeMethod: "moving-main-squash" as const,
        author: { login: "contributor", id: 5150, type: "User" },
      },
      "Version provenance pull-request author numeric identity changed",
    ],
  ] as const)(
    "rejects %s when the provider PR base has advanced to the landing parent",
    async (_label, options, message) => {
      const fixture = approvalFixture({
        reviewedBaseSha: movingMainParentSha,
        controllerSha: movingMainParentSha,
        controllerTreeSha: movingMainParentTreeSha,
        ...options,
      });
      await expect(
        verifyApprovedMerge({
          env: approvalEnv({
            GITHUB_REF: `refs/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${movingMainParentSha}`,
            GITHUB_SHA: movingMainParentSha,
            GITHUB_WORKFLOW_SHA: movingMainParentSha,
            RELEASE_CONTROLLER_SHA: movingMainParentSha,
          }),
          fetchImpl: fixture.fetchImpl,
          logger: { log() {} },
        }),
      ).rejects.toThrow(message);
      expect(fixture.requests.every((request) => request.method === "GET")).toBe(true);
    },
  );

  test.each([
    [{ movingMainOverlap: true }, "differs from the exact reviewed moving-main composition"],
    [{ movingMainSourceExtra: true }, "differs from the exact reviewed moving-main composition"],
    [
      { movingMainTreeTruncated: "source" as const },
      "moving-main release source tree is truncated",
    ],
    [{ patchComparisonWrongHead: true }, "reviewed release patch comparison identity changed"],
  ] as const)("rejects altered advanced-provider-base composition %#", async (options, message) => {
    await expect(
      verifyApprovedMerge({
        env: approvalEnv({
          GITHUB_REF: `refs/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${movingMainParentSha}`,
          GITHUB_SHA: movingMainParentSha,
          GITHUB_WORKFLOW_SHA: movingMainParentSha,
          RELEASE_CONTROLLER_SHA: movingMainParentSha,
        }),
        fetchImpl: approvalFixture({
          mergeMethod: "moving-main-squash",
          reviewedBaseSha: movingMainParentSha,
          controllerSha: movingMainParentSha,
          controllerTreeSha: movingMainParentTreeSha,
          ...options,
        }).fetchImpl,
        logger: { log() {} },
      }),
    ).rejects.toThrow(message);
  });

  test.each([
    ["overlapping integration change", { movingMainOverlap: true }],
    ["extra source path", { movingMainSourceExtra: true }],
  ] as const)("rejects moving-main composition with %s", async (_label, options) => {
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({
          mergeMethod: "moving-main-squash",
          ...options,
        }).fetchImpl,
        logger: { log() {} },
      }),
    ).rejects.toThrow("differs from the exact reviewed moving-main composition");
  });

  test.each([
    { movingMainOverlap: true },
    { movingMainSourceExtra: true },
    { movingMainParentRetainsBase: false },
    { movingMainTreeTruncated: "source" as const },
  ])("rejects altered queue merge composition %#", async (options) => {
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({ mergeMethod: "moving-main-merge", ...options }).fetchImpl,
        logger: { log() {} },
      }),
    ).rejects.toThrow();
  });

  // Runs 46433887990 and 47119224003: a hotfix PR re-landed a patch production
  // already had, so its merge changed nothing. Still refused, now with why.
  test.each(["moving-main-merge", "moving-main-squash"] as const)(
    "explains a %s that landed no change because the target already had the patch",
    async (mergeMethod) => {
      await expect(
        verifyApprovedMerge({
          env: approvalEnv(),
          fetchImpl: approvalFixture({ mergeMethod, movingMainEmptyLanding: true }).fetchImpl,
          logger: { log() {} },
        }),
      ).rejects.toThrow(
        "release source tree differs from the exact reviewed moving-main composition: source " +
          `${mergeSha} changed nothing on its first parent ${movingMainParentSha}, because that ` +
          "branch already contained this reviewed patch (for example from an earlier PR or a " +
          "promotion with the same change), so it has nothing new to release. Release the change " +
          "through the source that first carried it",
      );
    },
  );

  test("rejects a moving-main source whose integration parent does not retain the reviewed base", async () => {
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({
          mergeMethod: "moving-main-squash",
          movingMainParentRetainsBase: false,
        }).fetchImpl,
        logger: { log() {} },
      }),
    ).rejects.toThrow("moving-main integration base is not ahead of the reviewed base");
  });

  test("rejects truncated moving-main tree evidence", async () => {
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({
          mergeMethod: "moving-main-squash",
          movingMainTreeTruncated: "source",
        }).fetchImpl,
        logger: { log() {} },
      }),
    ).rejects.toThrow("moving-main release source tree is truncated");
  });

  test("accepts an exact release source retained as a strict ancestor across both main fences", async () => {
    const initialMainSha = "4".repeat(40);
    const terminalMainSha = "5".repeat(40);
    const fixture = approvalFixture({
      initialMainSha,
      terminalMainSha,
      sourceAncestorMainShas: [initialMainSha, terminalMainSha],
    });

    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: fixture.fetchImpl,
        logger: { log() {} },
      }),
    ).resolves.toEqual(expect.objectContaining({ sourceSha: mergeSha }));
    expect(
      fixture.requests.filter((request) =>
        request.path.startsWith(
          `/repos/${RELEASE_AUTOMATION_CONTRACT.repository}/compare/${mergeSha}...`,
        ),
      ),
    ).toHaveLength(2);
  });

  test("rejects diverged main at either release-source fence", async () => {
    const movedMain = "4".repeat(40);
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({ initialMainSha: movedMain }).fetchImpl,
      }),
    ).rejects.toThrow("initial release main is not ahead of the admitted source");

    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({ terminalMainSha: movedMain }).fetchImpl,
      }),
    ).rejects.toThrow("terminal release main is not ahead of the admitted source");
  });

  test("rejects incomplete ancestry comparison at either release-source fence", async () => {
    const initialMainSha = "4".repeat(40);
    const terminalMainSha = "5".repeat(40);
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({
          initialMainSha,
          sourceAncestorMainShas: [initialMainSha],
          sourceAncestorTotalCommitsByMainSha: { [initialMainSha]: null },
        }).fetchImpl,
      }),
    ).rejects.toThrow("initial release main ancestry comparison is incomplete");

    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({
          terminalMainSha,
          sourceAncestorMainShas: [terminalMainSha],
          sourceAncestorTotalCommitsByMainSha: { [terminalMainSha]: 2 },
        }).fetchImpl,
      }),
    ).rejects.toThrow("terminal release main ancestry comparison is incomplete");
  });

  test("records merged-source identity instead of a GitHub review PASS", async () => {
    const fixture = approvalFixture({
      mergeMethod: "single",
      reviewState: "COMMENTED",
    });
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: fixture.fetchImpl,
        logger: { log() {} },
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        mergeMethod: "single-commit-squash-or-rebase",
        review: expect.objectContaining({
          type: "merged-source",
          id: pullNumber,
        }),
      }),
    );
  });

  test("does not require a configured maintainer GitHub review", async () => {
    const fixture = approvalFixture({
      mergeMethod: "single",
      reviewState: "COMMENTED",
      author: RELEASE_AUTOMATION_CONTRACT.releaseApprovers[1],
      merger: RELEASE_AUTOMATION_CONTRACT.releaseApprovers[1],
      reviewer: RELEASE_AUTOMATION_CONTRACT.releaseApprovers[1],
    });
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: fixture.fetchImpl,
        logger: { log() {} },
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        mergeMethod: "single-commit-squash-or-rebase",
        review: expect.objectContaining({
          type: "merged-source",
        }),
      }),
    );
  });

  test("reconstructs source admission when GitHub deletes merged-head check projections", async () => {
    const fixture = approvalFixture({ headChecks: [] });
    const result = await verifyApprovedMerge({
      env: approvalEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
    });
    expect(result.sourceAdmission).toEqual({
      name: RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
      appSlug: "github-actions",
      appId: 15368,
      reconstructed: true,
      manifestSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(
      fixture.requests.filter(
        (request) =>
          request.path ===
          `/repos/${RELEASE_AUTOMATION_CONTRACT.repository}/commits/${headSha}/check-runs`,
      ),
    ).toHaveLength(2);
  });

  test("prefers one canonical recovered admission over duplicate draft-to-ready originals", async () => {
    const original = (id: number) => ({
      id,
      name: RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
      head_sha: headSha,
      status: "completed",
      conclusion: "success",
      external_id: `ordinary-${id}`,
      app: RELEASE_AUTOMATION_CONTRACT.githubActionsApp,
    });
    const fixture = approvalFixture({
      headChecks: [
        original(101),
        original(102),
        {
          ...original(103),
          external_id: recoveredSourceAdmissionExternalId(),
        },
      ],
    });

    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: fixture.fetchImpl,
        logger: { log() {} },
      }),
    ).resolves.toMatchObject({
      sourceAdmission: {
        name: RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
        appSlug: RELEASE_AUTOMATION_CONTRACT.githubActionsApp.slug,
        appId: RELEASE_AUTOMATION_CONTRACT.githubActionsApp.id,
      },
    });
  });

  test("rejects canonical recovered admissions from different recovery runs", async () => {
    const canonical = {
      name: RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
      head_sha: headSha,
      status: "completed",
      conclusion: "success",
      app: RELEASE_AUTOMATION_CONTRACT.githubActionsApp,
    };
    const fixture = approvalFixture({
      headChecks: [
        { ...canonical, id: 201, external_id: recoveredSourceAdmissionExternalId() },
        {
          ...canonical,
          id: 202,
          external_id: recoveredSourceAdmissionExternalId(recoveryRunId + 1),
        },
      ],
    });

    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: fixture.fetchImpl,
      }),
    ).rejects.toThrow("canonical recovered source-admission check is not unique");
  });

  test("accepts one recovery run's receipt projected twice by a lagging check-run listing", async () => {
    const canonical = {
      name: RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
      head_sha: headSha,
      external_id: recoveredSourceAdmissionExternalId(),
      app: RELEASE_AUTOMATION_CONTRACT.githubActionsApp,
    };
    const completed = { ...canonical, id: 202, status: "completed", conclusion: "success" };
    const started = { ...canonical, id: 201, status: "in_progress", conclusion: null };
    for (const headChecks of [
      [started, completed],
      [completed, started],
      [completed, { ...completed, id: 203 }],
    ]) {
      await expect(
        verifyApprovedMerge({
          env: approvalEnv(),
          fetchImpl: approvalFixture({ headChecks }).fetchImpl,
          logger: { log() {} },
        }),
      ).resolves.toMatchObject({
        sourceAdmission: { name: RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission },
      });
    }
    for (const headChecks of [
      [started, { ...started, id: 204 }],
      [completed, { ...completed, id: 205, conclusion: "failure" }],
    ]) {
      await expect(
        verifyApprovedMerge({
          env: approvalEnv(),
          fetchImpl: approvalFixture({ headChecks }).fetchImpl,
          logger: { log() {} },
        }),
      ).rejects.toThrow(/source.admission/i);
    }
  });

  test("rejects direct pushes, ambiguous associations, and reopened or unmerged PRs", async () => {
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({ associatedPullCount: 0 }).fetchImpl,
      }),
    ).rejects.toThrow("exactly one pull request");
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({ associatedPullCount: 2 }).fetchImpl,
      }),
    ).rejects.toThrow("exactly one pull request");
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({ pullState: "open", merged: false }).fetchImpl,
      }),
    ).rejects.toThrow("is not merged");
  });

  test("accepts independently recorded merge event time but rejects malformed timestamps", async () => {
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({ mergeEventTimestamp: "2026-07-23T12:00:01Z" }).fetchImpl,
        logger: { log() {} },
      }),
    ).resolves.toBeDefined();
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({ mergeEventTimestamp: "not-a-timestamp" }).fetchImpl,
      }),
    ).rejects.toThrow("provider merge event timestamp");
  });

  test("rejects an associated direct fast-forward with matching provider topology", async () => {
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({ mergeMethod: "single", mergeEvent: null }).fetchImpl,
      }),
    ).rejects.toThrow("exactly one provider merge event");
  });

  test("rejects tree, topology, and terminal-main drift", async () => {
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({ sourceTreeSha: "9".repeat(40) }).fetchImpl,
      }),
    ).rejects.toThrow("tree differs");
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({
          mergeMethod: "rebase",
          discontinuousCompare: true,
        }).fetchImpl,
      }),
    ).rejects.toThrow("discontinuity");
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({ terminalMainSha: "7".repeat(40) }).fetchImpl,
      }),
    ).rejects.toThrow("terminal release main is not ahead of the admitted source");
  });

  test("rejects duplicate, failed, or foreign source-admission and source checks", async () => {
    const success = (name: string, sha = headSha, appSlug = "github-actions", appId = 15368) => ({
      name,
      head_sha: sha,
      status: "completed",
      conclusion: "success",
      app: { slug: appSlug, id: appId },
    });
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({
          headChecks: [
            success(RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission),
            success(RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission),
          ],
        }).fetchImpl,
      }),
    ).rejects.toThrow("exactly one check run");
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({
          headChecks: [
            success(RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission, headSha, "forged-app"),
          ],
        }).fetchImpl,
      }),
    ).rejects.toThrow("not owned by the official GitHub Actions app");
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({
          headChecks: [
            success(
              RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
              headSha,
              "github-actions",
              999,
            ),
          ],
        }).fetchImpl,
      }),
    ).rejects.toThrow("not owned by the official GitHub Actions app");
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({
          headChecks: [success(RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission, mergeSha)],
        }).fetchImpl,
      }),
    ).rejects.toThrow("bound to another commit");
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({
          sourceChecks: RELEASE_AUTOMATION_CONTRACT.checks.requiredSource.map((name, index) => ({
            ...sourceCiCheck(name, index),
            conclusion: index === 0 ? "failure" : "success",
          })),
        }).fetchImpl,
      }),
    ).rejects.toThrow("authoritative check run did not complete successfully");
  });

  test("accepts official failed-job retry history when the latest CI attempt succeeds", async () => {
    const latestChecks = RELEASE_AUTOMATION_CONTRACT.checks.requiredSource.map((name, index) =>
      sourceCiCheck(name, index, { id: 7100 + index }),
    );
    const historicalChecks = RELEASE_AUTOMATION_CONTRACT.checks.requiredSource.map((name, index) =>
      sourceCiCheck(name, index, {
        id: 7000 + index,
        conclusion: index === 0 ? "failure" : "success",
      }),
    );
    const fixture = approvalFixture({
      sourceChecks: latestChecks,
      historicalSourceChecks: historicalChecks,
      sourceRun: {
        id: sourceCiRunId,
        run_attempt: sourceCiRunAttempt,
        status: "completed",
        conclusion: "success",
        event: "push",
        path: RELEASE_AUTOMATION_CONTRACT.ciWorkflowPath,
        head_sha: mergeSha,
        head_branch: RELEASE_AUTOMATION_CONTRACT.defaultBranch,
        check_suite_id: sourceCiCheckSuiteId,
        html_url:
          `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}` +
          `/actions/runs/${sourceCiRunId}`,
        repository: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
        head_repository: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
      },
      sourceAttemptJobs: RELEASE_AUTOMATION_CONTRACT.checks.requiredSource.map((name, index) =>
        sourceCiJob(name, index, { id: 7100 + index }),
      ),
    });

    const result = await verifyApprovedMerge({
      env: approvalEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
    });

    expect(result.requiredSourceChecks).toEqual(
      RELEASE_AUTOMATION_CONTRACT.checks.requiredSource.map((name, index) => ({
        name,
        appSlug: RELEASE_AUTOMATION_CONTRACT.githubActionsApp.slug,
        appId: RELEASE_AUTOMATION_CONTRACT.githubActionsApp.id,
        workflowRunId: sourceCiRunId,
        workflowRunAttempt: sourceCiRunAttempt,
        workflowJobId: 7100 + index,
      })),
    );
  });

  test("rejects failed latest CI attempts", async () => {
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({
          sourceRun: {
            id: sourceCiRunId,
            run_attempt: sourceCiRunAttempt,
            status: "completed",
            conclusion: "failure",
            event: "push",
            path: RELEASE_AUTOMATION_CONTRACT.ciWorkflowPath,
            head_sha: mergeSha,
            head_branch: RELEASE_AUTOMATION_CONTRACT.defaultBranch,
            check_suite_id: sourceCiCheckSuiteId,
            html_url:
              `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}` +
              `/actions/runs/${sourceCiRunId}`,
            repository: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
            head_repository: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
          },
        }).fetchImpl,
      }),
    ).rejects.toThrow("required source workflow did not complete successfully");
  });

  test("ignores same-name pull-request checks and binds the unique push CI run", async () => {
    const pullRequestRunId = 999999;
    const pullRequestCheckSuiteId = 999998;
    const pullRequestChecks = RELEASE_AUTOMATION_CONTRACT.checks.requiredSource.map(
      (name, index) => {
        const jobId = 8050 + index;
        return sourceCiCheck(name, 50 + index, {
          id: jobId,
          details_url:
            `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}` +
            `/actions/runs/${pullRequestRunId}/job/${jobId}`,
          check_suite: { id: pullRequestCheckSuiteId },
        });
      },
    );
    const result = await verifyApprovedMerge({
      env: approvalEnv(),
      fetchImpl: approvalFixture({
        historicalSourceChecks: pullRequestChecks,
        otherSourceRuns: {
          [pullRequestRunId]: {
            id: pullRequestRunId,
            run_attempt: 1,
            status: "completed",
            conclusion: "failure",
            event: "pull_request",
            path: RELEASE_AUTOMATION_CONTRACT.ciWorkflowPath,
            head_sha: mergeSha,
            head_branch: "main",
            check_suite_id: pullRequestCheckSuiteId,
            html_url:
              `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}` +
              `/actions/runs/${pullRequestRunId}`,
            repository: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
            head_repository: {
              full_name: RELEASE_AUTOMATION_CONTRACT.repository,
            },
          },
        },
      }).fetchImpl,
      logger: { log() {} },
    });

    expect(
      result.requiredSourceChecks.every((check) => check.workflowRunId === sourceCiRunId),
    ).toBe(true);
  });

  test("rejects multiple push CI workflow runs on the source SHA", async () => {
    const duplicateRunId = 999999;
    const duplicateCheckSuiteId = 999998;
    const duplicateChecks = RELEASE_AUTOMATION_CONTRACT.checks.requiredSource.map((name, index) => {
      const jobId = 8050 + index;
      return sourceCiCheck(name, 50 + index, {
        id: jobId,
        details_url:
          `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}` +
          `/actions/runs/${duplicateRunId}/job/${jobId}`,
        check_suite: { id: duplicateCheckSuiteId },
      });
    });
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({
          historicalSourceChecks: duplicateChecks,
          otherSourceRuns: {
            [duplicateRunId]: {
              id: duplicateRunId,
              run_attempt: 1,
              status: "completed",
              conclusion: "success",
              event: "push",
              path: RELEASE_AUTOMATION_CONTRACT.ciWorkflowPath,
              head_sha: mergeSha,
              head_branch: RELEASE_AUTOMATION_CONTRACT.defaultBranch,
              check_suite_id: duplicateCheckSuiteId,
              html_url:
                `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}` +
                `/actions/runs/${duplicateRunId}`,
              repository: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
              head_repository: {
                full_name: RELEASE_AUTOMATION_CONTRACT.repository,
              },
            },
          },
        }).fetchImpl,
      }),
    ).rejects.toThrow("required source checks do not identify exactly one push CI workflow run");
  });

  test("requires the immutable reviewed-head evidence ref", async () => {
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({ releaseHeadRefSha: null }).fetchImpl,
      }),
    ).rejects.toThrow("failed with HTTP 404");
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({ releaseHeadRefSha: "9".repeat(40) }).fetchImpl,
      }),
    ).rejects.toThrow("release head evidence ref points to another commit");
  });

  test("requires a published immutable provider-authored release for the retained head", async () => {
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({ release: null }).fetchImpl,
      }),
    ).rejects.toThrow("failed with HTTP 404");
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({
          release: { ...releaseHeadRelease(), immutable: false },
        }).fetchImpl,
      }),
    ).rejects.toThrow("is not a published immutable prerelease");
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({
          release: { ...releaseHeadRelease(), draft: true },
        }).fetchImpl,
      }),
    ).rejects.toThrow("is not a published immutable prerelease");
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({
          release: {
            ...releaseHeadRelease(),
            author: { login: "attacker", id: 999, type: "User" },
          },
        }).fetchImpl,
      }),
    ).rejects.toThrow("release head immutable release author numeric identity changed");
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({
          release: {
            ...releaseHeadRelease(),
            author: {
              login: "github-actions",
              id: RELEASE_AUTOMATION_CONTRACT.versionAuthor.id,
              type: RELEASE_AUTOMATION_CONTRACT.versionAuthor.type,
            },
          },
        }).fetchImpl,
        logger: { log() {} },
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        releaseHeadRelease: expect.objectContaining({
          authorId: RELEASE_AUTOMATION_CONTRACT.versionAuthor.id,
          authorLogin: RELEASE_AUTOMATION_CONTRACT.versionAuthor.login,
          authorType: RELEASE_AUTOMATION_CONTRACT.versionAuthor.type,
        }),
      }),
    );
    await expect(
      verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture({
          release: {
            ...releaseHeadRelease(),
            author: {
              ...RELEASE_AUTOMATION_CONTRACT.versionAuthor,
              type: "User",
            },
          },
        }).fetchImpl,
      }),
    ).rejects.toThrow("release head immutable release author account type changed");
  });

  test("uses all check runs so a failed run hidden by a successful rerequest is rejected", async () => {
    const successful = {
      name: RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
      head_sha: headSha,
      status: "completed",
      conclusion: "success",
      app: RELEASE_AUTOMATION_CONTRACT.githubActionsApp,
    };
    const fixture = approvalFixture({
      headChecks: [successful],
      historicalHeadChecks: [{ ...successful, conclusion: "failure" }],
    });
    await expect(
      verifyApprovedMerge({ env: approvalEnv(), fetchImpl: fixture.fetchImpl }),
    ).rejects.toThrow("exactly one check run");
    expect(
      fixture.requests
        .filter((request) => request.path.endsWith("/check-runs"))
        .every((request) => request.query.get("filter") === "all"),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Version-head release ("merge-version-head"): the exact bot Version PR head S
// released from the two-parent merge commit M that landed it.
// ---------------------------------------------------------------------------

const versionHeadSourceSha = headSha;
const versionHeadBaseSha = baseSha;
const versionHeadMergeSha = mergeSha;
const versionHeadMainParentSha = movingMainParentSha;
const versionHeadMergeTreeSha = "ab".repeat(20);
const versionHeadChangesetTreeSha = "cd".repeat(20);
const versionHeadRunId = 40022525106;
const versionHeadRunAttempt = 2;
const versionHeadAutomationCheckId = 120654049279;
const versionHeadLogHost = "https://logs.example.test";

function versionHeadAutomationExternalId(pr = pullNumber, head = versionHeadSourceSha) {
  return `opengeni:release-automation:automation-ci:v1:pr:${pr}:head:${head}`;
}

function versionHeadAutomationCheck(overrides: Record<string, unknown> = {}) {
  return {
    id: versionHeadAutomationCheckId,
    name: RELEASE_AUTOMATION_CONTRACT.checks.automationCi,
    head_sha: versionHeadSourceSha,
    status: "completed",
    conclusion: "success",
    external_id: versionHeadAutomationExternalId(),
    app: RELEASE_AUTOMATION_CONTRACT.githubActionsApp,
    ...overrides,
  };
}

function versionHeadRun(id = versionHeadRunId, overrides: Record<string, unknown> = {}) {
  return {
    id,
    run_attempt: versionHeadRunAttempt,
    status: "completed",
    conclusion: "success",
    event: "workflow_dispatch",
    path: RELEASE_AUTOMATION_CONTRACT.ciWorkflowPath,
    head_branch: RELEASE_AUTOMATION_CONTRACT.defaultBranch,
    head_sha: versionHeadBaseSha,
    html_url:
      `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}` +
      `/actions/runs/${id}`,
    repository: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
    head_repository: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
    ...overrides,
  };
}

function versionHeadJob(
  name: string,
  id: number,
  run: { id: number; run_attempt: number },
  overrides: Record<string, unknown> = {},
) {
  return {
    id,
    name,
    run_id: run.id,
    run_attempt: run.run_attempt,
    status: "completed",
    conclusion: "success",
    head_sha: versionHeadBaseSha,
    head_branch: RELEASE_AUTOMATION_CONTRACT.defaultBranch,
    html_url:
      `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}` +
      `/actions/runs/${run.id}/job/${id}`,
    check_run_url:
      `${RELEASE_AUTOMATION_CONTRACT.apiUrl}/repos/${RELEASE_AUTOMATION_CONTRACT.repository}` +
      `/check-runs/${id}`,
    ...overrides,
  };
}

// Job IDs are derived from the run ID so several runs never share a job.
function versionHeadJobIds(workflowRunId: number) {
  const base = (workflowRunId % 100_000) * 10;
  return {
    admission: base + 1,
    report: base + 2,
    required: RELEASE_AUTOMATION_CONTRACT.checks.requiredSource.map((_, index) => base + 3 + index),
  };
}

function versionHeadJobs(
  run: { id: number; run_attempt: number },
  overrides: {
    admission?: Record<string, unknown>;
    report?: Record<string, unknown>;
    required?: Record<string, unknown>;
    reportSteps?: Array<Record<string, unknown>>;
  } = {},
) {
  const ids = versionHeadJobIds(run.id);
  return [
    versionHeadJob(
      RELEASE_AUTOMATION_CONTRACT.checks.automationCiAdmissionJob,
      ids.admission,
      run,
      overrides.admission,
    ),
    ...RELEASE_AUTOMATION_CONTRACT.checks.requiredSource.map((name, index) =>
      versionHeadJob(name, ids.required[index], run, index === 0 ? overrides.required : {}),
    ),
    versionHeadJob(RELEASE_AUTOMATION_CONTRACT.checks.automationCiReportJob, ids.report, run, {
      steps: overrides.reportSteps ?? [
        { name: "Check out trusted workflow source", status: "completed", conclusion: "success" },
        {
          name: RELEASE_AUTOMATION_CONTRACT.checks.automationCiReportStep,
          status: "completed",
          conclusion: "success",
        },
      ],
      ...overrides.report,
    }),
  ];
}

function versionHeadReportLog(
  options: {
    pr?: number | string;
    head?: string;
    base?: string;
    kind?: string;
    conclusion?: string;
    error?: boolean;
    bom?: boolean;
    ansi?: boolean;
  } = {},
) {
  const payloads = [
    "Current runner version: '2.329.0'",
    `Complete job name: ${RELEASE_AUTOMATION_CONTRACT.checks.automationCiReportJob}`,
    "##[group]Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    "with:",
    `  ref: ${versionHeadBaseSha}`,
    "env:",
    `  AUTOMATION_PR_NUMBER: ${options.pr ?? pullNumber}`,
    "##[endgroup]",
    `${options.ansi ? "\u001b[36;1m" : ""}##[group]Run node scripts/check-release-pr-automation.mjs complete-version-check`,
    `${options.ansi ? "\u001b[36;1m" : ""}node scripts/check-release-pr-automation.mjs complete-version-check${options.ansi ? "\u001b[0m" : ""}`,
    "shell: /usr/bin/bash -e {0}",
    "env:",
    `  AUTOMATION_PR_NUMBER: ${options.pr ?? pullNumber}`,
    `  AUTOMATION_HEAD_SHA: ${options.head ?? versionHeadSourceSha}`,
    `  AUTOMATION_BASE_SHA: ${options.base ?? versionHeadBaseSha}`,
    "  AUTOMATION_SOURCE_RUN_ID: 40022322688",
    "  AUTOMATION_SOURCE_RUN_ATTEMPT: 1",
    `  AUTOMATION_CHECK_KIND: ${options.kind ?? "automation-ci"}`,
    `  AUTOMATION_CHECK_CONCLUSION: ${options.conclusion ?? "success"}`,
    "  GITHUB_TOKEN: ***",
    "##[endgroup]",
    ...(options.error ? ["##[error]Process completed with exit code 1."] : []),
    "Cleaning up orphan processes",
  ];
  const text = payloads
    .map(
      (payload, index) =>
        `2026-10-23T22:14:${String(10 + index).padStart(2, "0")}.1234567Z ${payload}`,
    )
    .join("\r\n");
  return `${options.bom === false ? "" : "\uFEFF"}${text}\r\n`;
}

function versionHeadFixture(
  options: {
    author?: Record<string, unknown>;
    headRef?: string;
    pullState?: string;
    merged?: boolean;
    commitCount?: number;
    sourceParents?: string[];
    mergeParents?: string[];
    sourceAssociations?: Array<Record<string, unknown>>;
    mergeAssociations?: Array<Record<string, unknown>>;
    patchComparison?: Record<string, unknown>;
    initialMainSha?: string;
    terminalMainSha?: string;
    ancestry?: string[];
    controllerSha?: string;
    controllerTreeSha?: string;
    changesetEntries?: Array<Record<string, unknown>>;
    rootTreeEntries?: Array<Record<string, unknown>>;
    sourceChecks?: Array<Record<string, unknown>>;
    runs?: Array<Record<string, unknown>>;
    listingTotalCount?: number;
    jobsByRun?: Record<number, Array<Record<string, unknown>>>;
    logsByJob?: Record<number, string | Uint8Array>;
    logDelivery?: "redirect" | "direct" | "insecure-redirect";
    releaseHeadRefSha?: string | null;
    mergeEvent?: Record<string, unknown> | null;
  } = {},
) {
  const requests: Array<RequestRecord & { authorized: boolean }> = [];
  const prefix = `/repos/${RELEASE_AUTOMATION_CONTRACT.repository}`;
  const retainedControllerSha = options.controllerSha ?? controllerSha;
  const initialMainSha = options.initialMainSha ?? versionHeadMergeSha;
  const terminalMainSha = options.terminalMainSha ?? initialMainSha;
  const ancestry = new Set(
    options.ancestry ?? [
      `${versionHeadSourceSha}...${versionHeadMergeSha}`,
      `${versionHeadSourceSha}...${initialMainSha}`,
      `${versionHeadSourceSha}...${terminalMainSha}`,
      `${versionHeadMergeSha}...${initialMainSha}`,
      `${versionHeadMergeSha}...${terminalMainSha}`,
    ],
  );
  const commitCount = options.commitCount ?? 1;
  const merger = { login: "merge-maintainer", id: 1234567, type: "User" };
  const pullSummary = {
    number: pullNumber,
    merge_commit_sha: versionHeadMergeSha,
    base: { sha: versionHeadBaseSha },
    head: { sha: versionHeadSourceSha },
  };
  const runs = options.runs ?? [versionHeadRun()];
  const jobsByRun: Record<number, Array<Record<string, unknown>>> = {
    ...Object.fromEntries(
      runs.map((run) => [
        Number(run.id),
        versionHeadJobs({ id: Number(run.id), run_attempt: Number(run.run_attempt) }),
      ]),
    ),
    ...options.jobsByRun,
  };
  const logsByJob: Record<number, string | Uint8Array> = {
    ...Object.fromEntries(
      runs.map((run) => [versionHeadJobIds(Number(run.id)).report, versionHeadReportLog()]),
    ),
    ...options.logsByJob,
  };
  const mergeEvent =
    options.mergeEvent === null
      ? []
      : [
          options.mergeEvent ?? {
            id: 7001,
            node_id: "ME_fixture",
            url: `${RELEASE_AUTOMATION_CONTRACT.apiUrl}${prefix}/issues/events/7001`,
            event: "merged",
            actor: merger,
            commit_id: versionHeadMergeSha,
            commit_url: `${RELEASE_AUTOMATION_CONTRACT.apiUrl}${prefix}/commits/${versionHeadMergeSha}`,
            created_at: "2026-10-23T22:14:47Z",
          },
        ];
  let mainReads = 0;
  async function fetchImpl(input: string | URL | Request, init?: RequestInit) {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    requests.push({
      method,
      path: url.pathname,
      query: url.searchParams,
      authorized: headers.has("Authorization"),
    });
    if (url.origin === versionHeadLogHost) {
      const body = logsByJob[Number(url.pathname.split("/").at(-1))];
      if (body === undefined) return new Response("missing", { status: 404 });
      return new Response(body, { status: 200 });
    }
    if (method !== "GET") return response({ message: `unexpected ${method}` }, 405);
    if (url.pathname === `${prefix}/git/ref/heads/main`) {
      mainReads += 1;
      return response(mainRef(mainReads === 1 ? initialMainSha : terminalMainSha));
    }
    if (url.pathname === prefix) return response(repository());
    if (url.pathname === `${prefix}/git/commits/${versionHeadSourceSha}`)
      return response({
        sha: versionHeadSourceSha,
        tree: { sha: headTreeSha },
        parents: (options.sourceParents ?? [versionHeadBaseSha]).map((sha) => ({ sha })),
      });
    if (url.pathname === `${prefix}/git/commits/${versionHeadMergeSha}`)
      return response({
        sha: versionHeadMergeSha,
        tree: { sha: versionHeadMergeTreeSha },
        parents: (options.mergeParents ?? [versionHeadMainParentSha, versionHeadSourceSha]).map(
          (sha) => ({ sha }),
        ),
      });
    if (url.pathname === `${prefix}/git/commits/${versionHeadBaseSha}`)
      return response({
        sha: versionHeadBaseSha,
        tree: { sha: baseTreeSha },
        parents: [{ sha: "1".repeat(40) }],
      });
    if (url.pathname === `${prefix}/git/commits/${retainedControllerSha}`)
      return response({
        sha: retainedControllerSha,
        tree: { sha: options.controllerTreeSha ?? baseTreeSha },
        parents: [{ sha: "3".repeat(40) }],
      });
    const tagPrefix = `${prefix}/git/ref/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}`;
    if (url.pathname === `${tagPrefix}${retainedControllerSha}`)
      return response({
        ref: `refs/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${retainedControllerSha}`,
        object: { type: "commit", sha: retainedControllerSha },
      });
    if (url.pathname === `${tagPrefix}${versionHeadSourceSha}`) {
      if (options.releaseHeadRefSha === null)
        return response({ message: "missing release head ref" }, 404);
      return response({
        ref: `refs/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${versionHeadSourceSha}`,
        object: { type: "commit", sha: options.releaseHeadRefSha ?? versionHeadSourceSha },
      });
    }
    const releasePrefix = `${prefix}/releases/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}`;
    if (url.pathname === `${releasePrefix}${retainedControllerSha}`)
      return response(releaseHeadRelease(retainedControllerSha));
    if (url.pathname === `${releasePrefix}${versionHeadSourceSha}`)
      return response(releaseHeadRelease(versionHeadSourceSha));
    if (url.pathname === `${prefix}/commits/${versionHeadSourceSha}/pulls`)
      return response(options.sourceAssociations ?? [pullSummary]);
    if (url.pathname === `${prefix}/commits/${versionHeadMergeSha}/pulls`)
      return response(options.mergeAssociations ?? [pullSummary]);
    if (url.pathname === `${prefix}/pulls/${pullNumber}`)
      return response({
        number: pullNumber,
        html_url: `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}/pull/${pullNumber}`,
        state: options.pullState ?? "closed",
        merged: options.merged ?? true,
        merge_commit_sha: versionHeadMergeSha,
        merged_at: "2026-10-23T22:14:46Z",
        user: options.author ?? RELEASE_AUTOMATION_CONTRACT.versionAuthor,
        merged_by: merger,
        base: {
          ref: "main",
          sha: versionHeadBaseSha,
          repo: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
        },
        head: {
          ref: options.headRef ?? RELEASE_AUTOMATION_CONTRACT.versionBranch,
          sha: versionHeadSourceSha,
          repo: { full_name: RELEASE_AUTOMATION_CONTRACT.repository },
        },
        commits: commitCount,
        changed_files: 3,
        requested_reviewers: [],
      });
    if (url.pathname === `${prefix}/issues/${pullNumber}/timeline`) return response(mergeEvent);
    if (url.pathname === `${prefix}/compare/${versionHeadBaseSha}...${versionHeadSourceSha}`)
      return response(
        options.patchComparison ?? {
          status: "ahead",
          base_commit: { sha: versionHeadBaseSha },
          merge_base_commit: { sha: versionHeadBaseSha },
          ahead_by: 1,
          behind_by: 0,
          total_commits: 1,
          commits: [{ sha: versionHeadSourceSha, parents: [{ sha: versionHeadBaseSha }] }],
        },
      );
    const compareMatch = url.pathname.match(
      new RegExp(`^${prefix}/compare/([0-9a-f]{40})\\.\\.\\.([0-9a-f]{40})$`),
    );
    if (compareMatch) {
      const [, from, to] = compareMatch;
      return response(
        ancestry.has(`${from}...${to}`)
          ? {
              status: "ahead",
              base_commit: { sha: from },
              merge_base_commit: { sha: from },
              ahead_by: 1,
              behind_by: 0,
              total_commits: 1,
              commits: [{ sha: to, parents: [{ sha: from }] }],
            }
          : {
              status: "diverged",
              base_commit: { sha: from },
              merge_base_commit: { sha: "6".repeat(40) },
              ahead_by: 1,
              behind_by: 1,
              total_commits: 1,
              commits: [{ sha: to, parents: [{ sha: "6".repeat(40) }] }],
            },
      );
    }
    if (url.pathname === `${prefix}/git/trees/${headTreeSha}`)
      return response({
        sha: headTreeSha,
        truncated: false,
        tree: options.rootTreeEntries ?? [
          { path: ".changeset", mode: "040000", type: "tree", sha: versionHeadChangesetTreeSha },
          { path: "package.json", mode: "100644", type: "blob", sha: "2".repeat(40) },
        ],
      });
    if (url.pathname === `${prefix}/git/trees/${versionHeadChangesetTreeSha}`)
      return response({
        sha: versionHeadChangesetTreeSha,
        truncated: false,
        tree: options.changesetEntries ?? [
          { path: "README.md", mode: "100644", type: "blob", sha: "3".repeat(40) },
          { path: "config.json", mode: "100644", type: "blob", sha: "4".repeat(40) },
        ],
      });
    if (url.pathname === `${prefix}/commits/${versionHeadSourceSha}/check-runs`)
      return response({
        check_runs: options.sourceChecks ?? [
          {
            name: RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
            head_sha: versionHeadSourceSha,
            status: "completed",
            conclusion: "success",
            external_id:
              `opengeni:release-automation:source-admission:v1:` +
              `pr:${pullNumber}:head:${versionHeadSourceSha}`,
            app: RELEASE_AUTOMATION_CONTRACT.githubActionsApp,
          },
          versionHeadAutomationCheck(),
        ],
      });
    if (
      url.pathname ===
      `${prefix}/actions/workflows/${RELEASE_AUTOMATION_CONTRACT.ciWorkflowFile}/runs`
    )
      return response({
        total_count: options.listingTotalCount ?? runs.length,
        workflow_runs: runs,
      });
    const jobsMatch = url.pathname.match(
      new RegExp(`^${prefix}/actions/runs/([1-9][0-9]*)/attempts/([1-9][0-9]*)/jobs$`),
    );
    if (jobsMatch) {
      const jobs = jobsByRun[Number(jobsMatch[1])] ?? [];
      return response({ total_count: jobs.length, jobs });
    }
    const logMatch = url.pathname.match(new RegExp(`^${prefix}/actions/jobs/([1-9][0-9]*)/logs$`));
    if (logMatch && options.logDelivery === "direct") {
      const body = logsByJob[Number(logMatch[1])];
      if (body === undefined) return new Response("missing", { status: 404 });
      return new Response(body, { status: 200 });
    }
    if (logMatch)
      return new Response(null, {
        status: 302,
        headers: {
          location:
            options.logDelivery === "insecure-redirect"
              ? `http://logs.example.test/job-logs/${logMatch[1]}`
              : `${versionHeadLogHost}/job-logs/${logMatch[1]}`,
        },
      });
    return response({ message: `unexpected ${method} ${url.pathname}` }, 404);
  }
  return { fetchImpl, requests };
}

function versionHeadEnv(overrides: Record<string, string> = {}) {
  return approvalEnv({ SOURCE_SHA: versionHeadSourceSha, ...overrides });
}

async function admitVersionHead(
  fixture: ReturnType<typeof versionHeadFixture>,
  env = versionHeadEnv(),
) {
  return verifyApprovedMerge({ env, fetchImpl: fixture.fetchImpl, logger: { log() {} } });
}

describe("Version-head release from its merge commit", () => {
  test("admits the exact bot Version PR head keyed to its own tree, never the merge result", async () => {
    const fixture = versionHeadFixture();
    const result = await admitVersionHead(fixture);
    expect(result).toMatchObject({
      version: 2,
      admissionMode: "merge-version-head",
      mergeMethod: "merge-version-head",
      sourceSha: versionHeadSourceSha,
      sourceTreeSha: headTreeSha,
      sourceParents: [versionHeadBaseSha],
      pullRequestNumber: pullNumber,
      providerPullCommitCount: 1,
      reviewedBaseSha: versionHeadBaseSha,
      reviewedHeadSha: versionHeadSourceSha,
      reviewedHeadTreeSha: headTreeSha,
      releaseHead: {
        name: `${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${versionHeadSourceSha}`,
        sha: versionHeadSourceSha,
      },
      sourceComposition: {
        type: "version-head-released-from-merge-commit",
        versionBaseSha: versionHeadBaseSha,
        mergeCommitSha: versionHeadMergeSha,
        mergeCommitTreeSha: versionHeadMergeTreeSha,
        mergeCommitParents: [versionHeadMainParentSha, versionHeadSourceSha],
      },
      review: { type: "merged-source", id: pullNumber },
      automationCi: {
        name: RELEASE_AUTOMATION_CONTRACT.checks.automationCi,
        sha: versionHeadSourceSha,
        checkRunId: versionHeadAutomationCheckId,
        externalId: versionHeadAutomationExternalId(),
        workflowEvent: "workflow_dispatch",
        workflowSha: versionHeadBaseSha,
        workflowRunId: versionHeadRunId,
        workflowRunAttempt: versionHeadRunAttempt,
        admissionJobId: versionHeadJobIds(versionHeadRunId).admission,
        reportJobId: versionHeadJobIds(versionHeadRunId).report,
      },
    });
    // The released tree is S's own tree, distinct from the merge result's.
    expect(result.sourceTreeSha).not.toBe(versionHeadMergeTreeSha);
    expect(result.automationCi.reportJobLogSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.requiredSourceChecks).toEqual(
      RELEASE_AUTOMATION_CONTRACT.checks.requiredSource.map((name, index) => ({
        name,
        appSlug: RELEASE_AUTOMATION_CONTRACT.githubActionsApp.slug,
        appId: RELEASE_AUTOMATION_CONTRACT.githubActionsApp.id,
        workflowRunId: versionHeadRunId,
        workflowRunAttempt: versionHeadRunAttempt,
        workflowJobId: versionHeadJobIds(versionHeadRunId).required[index],
      })),
    );
    const paths = fixture.requests.map((request) => request.path);
    const prefix = `/repos/${RELEASE_AUTOMATION_CONTRACT.repository}`;
    // M's tree, checks and push CI are never consulted as release content.
    expect(paths).not.toContain(`${prefix}/git/trees/${versionHeadMergeTreeSha}`);
    expect(paths).not.toContain(`${prefix}/commits/${versionHeadMergeSha}/check-runs`);
    expect(paths).not.toContain(
      `${prefix}/releases/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${versionHeadMergeSha}`,
    );
    const listing = fixture.requests.find((request) => request.path.endsWith("/runs"));
    expect(listing?.query.get("event")).toBe("workflow_dispatch");
    expect(listing?.query.get("head_sha")).toBe(versionHeadBaseSha);
    expect(listing?.query.get("branch")).toBe("main");
    // The signed log location never receives the GitHub credential.
    const logDownloads = fixture.requests.filter((request) =>
      request.path.startsWith("/job-logs/"),
    );
    expect(logDownloads).toHaveLength(1);
    expect(logDownloads.every((request) => !request.authorized)).toBe(true);
  });

  test("admits with a retained later controller and main ahead of the merge commit", async () => {
    const laterControllerSha = "4".repeat(40);
    const laterMainSha = "5".repeat(40);
    const fixture = versionHeadFixture({
      controllerSha: laterControllerSha,
      controllerTreeSha: "7".repeat(40),
      initialMainSha: laterMainSha,
      ancestry: [
        `${versionHeadSourceSha}...${laterMainSha}`,
        `${versionHeadMergeSha}...${laterMainSha}`,
        `${versionHeadSourceSha}...${laterControllerSha}`,
        `${laterControllerSha}...${laterMainSha}`,
      ],
    });
    const result = await admitVersionHead(
      fixture,
      versionHeadEnv({
        GITHUB_REF: `refs/tags/${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${laterControllerSha}`,
        GITHUB_SHA: laterControllerSha,
        GITHUB_WORKFLOW_SHA: laterControllerSha,
        RELEASE_CONTROLLER_SHA: laterControllerSha,
      }),
    );
    expect(result).toMatchObject({
      mergeMethod: "merge-version-head",
      sourceSha: versionHeadSourceSha,
      sourceTreeSha: headTreeSha,
      controller: { sha: laterControllerSha, treeSha: "7".repeat(40) },
    });
  });

  test("keeps the existing merge-result source path unchanged", async () => {
    const fixture = approvalFixture();
    const result = await verifyApprovedMerge({
      env: approvalEnv(),
      fetchImpl: fixture.fetchImpl,
      logger: { log() {} },
    });
    expect(result.mergeMethod).toBe("merge");
    expect(result.sourceSha).toBe(mergeSha);
    expect(result.admissionMode).toBeUndefined();
    expect(result).not.toHaveProperty("automationCi");
  });

  test("skips unrelated green runs at the Version base and records the newest bound run", async () => {
    const olderRunId = 40022525100;
    const unrelatedRunId = 40022525200;
    const failedReportRunId = 40022525300;
    const newestRunId = 40022525400;
    const runs = [
      versionHeadRun(olderRunId),
      versionHeadRun(unrelatedRunId),
      versionHeadRun(failedReportRunId),
      versionHeadRun(newestRunId),
      versionHeadRun(40022525500, { conclusion: "failure" }),
    ];
    const failedReportRun = { id: failedReportRunId, run_attempt: versionHeadRunAttempt };
    const fixture = versionHeadFixture({
      runs,
      jobsByRun: {
        [failedReportRunId]: versionHeadJobs(failedReportRun, {
          report: { conclusion: "failure" },
        }),
      },
      logsByJob: {
        [versionHeadJobIds(unrelatedRunId).report]: versionHeadReportLog({
          head: "e1".repeat(20),
          conclusion: "failure",
        }),
      },
    });
    const result = await admitVersionHead(fixture);
    expect(result.automationCi.workflowRunId).toBe(newestRunId);
    expect(result.requiredSourceChecks[0].workflowRunId).toBe(newestRunId);
    const downloaded = fixture.requests
      .filter((request) => request.path.startsWith("/job-logs/"))
      .map((request) => Number(request.path.split("/").at(-1)));
    expect(downloaded).not.toContain(versionHeadJobIds(failedReportRunId).report);
  });

  test("rejects a source that is not the second parent of the Version PR merge commit", async () => {
    for (const mergeParents of [
      [versionHeadSourceSha, versionHeadMainParentSha],
      [versionHeadMainParentSha],
      [versionHeadMainParentSha, "e2".repeat(20)],
      [versionHeadMainParentSha, versionHeadSourceSha, "e3".repeat(20)],
    ]) {
      await expect(admitVersionHead(versionHeadFixture({ mergeParents }))).rejects.toThrow(
        "release source is not the second parent of the Version PR merge commit",
      );
    }
  });

  test("rejects a merge commit that is not exactly this Version PR's merge result", async () => {
    const summary = {
      number: pullNumber,
      merge_commit_sha: versionHeadMergeSha,
      base: { sha: versionHeadBaseSha },
      head: { sha: versionHeadSourceSha },
    };
    for (const mergeAssociations of [
      [],
      [summary, { ...summary, number: pullNumber + 1 }],
      [{ ...summary, number: pullNumber + 1 }],
      [{ ...summary, head: { sha: "e4".repeat(20) } }],
    ]) {
      await expect(admitVersionHead(versionHeadFixture({ mergeAssociations }))).rejects.toThrow(
        "Version PR merge commit is not associated with exactly one pull request",
      );
    }
    await expect(
      admitVersionHead(
        versionHeadFixture({
          sourceAssociations: [summary, { ...summary, number: pullNumber + 1 }],
        }),
      ),
    ).rejects.toThrow("release source is not associated with exactly one pull request");
    await expect(admitVersionHead(versionHeadFixture({ mergeEvent: null }))).rejects.toThrow(
      "exactly one provider merge event",
    );
    await expect(
      admitVersionHead(versionHeadFixture({ pullState: "open", merged: false })),
    ).rejects.toThrow("associated pull request is not merged");
  });

  test("rejects a merge commit that main does not retain", async () => {
    const laterMainSha = "5".repeat(40);
    await expect(
      admitVersionHead(
        versionHeadFixture({
          initialMainSha: laterMainSha,
          ancestry: [`${versionHeadSourceSha}...${laterMainSha}`],
        }),
      ),
    ).rejects.toThrow("initial release main is not ahead of the Version PR merge commit");
  });

  test("rejects any pull request other than the bot Version PR, including a feature PR head", async () => {
    const human = { login: "feature-author", id: 7654321, type: "User" };
    for (const fixtureOptions of [
      { author: human },
      { headRef: "feature/release-shortcut" },
      { author: human, headRef: "feature/release-shortcut", commitCount: 3 },
      { author: { ...RELEASE_AUTOMATION_CONTRACT.versionAuthor, id: 1 } },
    ]) {
      await expect(admitVersionHead(versionHeadFixture(fixtureOptions))).rejects.toThrow(
        "only the bot Version PR head may be released from its merge commit",
      );
    }
  });

  test("rejects a Version PR that is not one generated commit on its reviewed base", async () => {
    await expect(admitVersionHead(versionHeadFixture({ commitCount: 2 }))).rejects.toThrow(
      "not one generated commit on its Version base",
    );
    await expect(
      admitVersionHead(
        versionHeadFixture({ sourceParents: [versionHeadBaseSha, versionHeadMainParentSha] }),
      ),
    ).rejects.toThrow("not one generated commit on its Version base");
    await expect(
      admitVersionHead(
        versionHeadFixture({
          patchComparison: {
            status: "ahead",
            base_commit: { sha: versionHeadBaseSha },
            merge_base_commit: { sha: versionHeadBaseSha },
            ahead_by: 2,
            behind_by: 0,
            total_commits: 2,
            commits: [{ sha: "e5".repeat(20) }, { sha: versionHeadSourceSha }],
          },
        }),
      ),
    ).rejects.toThrow("not directly on its reviewed patch base");
  });

  test("rejects pending changesets on the Version head and allows only the README", async () => {
    await expect(
      admitVersionHead(
        versionHeadFixture({
          changesetEntries: [
            { path: "README.md", mode: "100644", type: "blob", sha: "3".repeat(40) },
            { path: "brave-lions-sing.md", mode: "100644", type: "blob", sha: "5".repeat(40) },
          ],
        }),
      ),
    ).rejects.toThrow("still contains 1 pending changeset(s)");
    await expect(
      admitVersionHead(
        versionHeadFixture({
          rootTreeEntries: [
            { path: "package.json", mode: "100644", type: "blob", sha: "2".repeat(40) },
          ],
        }),
      ),
    ).resolves.toMatchObject({ mergeMethod: "merge-version-head" });
    await expect(
      admitVersionHead(
        versionHeadFixture({
          rootTreeEntries: [
            { path: ".changeset", mode: "100644", type: "blob", sha: "2".repeat(40) },
          ],
        }),
      ),
    ).rejects.toThrow(".changeset entry is not a directory");
  });

  test("requires the retained release head for the Version head", async () => {
    await expect(admitVersionHead(versionHeadFixture({ releaseHeadRefSha: null }))).rejects.toThrow(
      "HTTP 404",
    );
  });

  test("rejects a missing, red, or foreign exact-head Automation PR CI check", async () => {
    const admissionCheck = {
      name: RELEASE_AUTOMATION_CONTRACT.checks.sourceAdmission,
      head_sha: versionHeadSourceSha,
      status: "completed",
      conclusion: "success",
      app: RELEASE_AUTOMATION_CONTRACT.githubActionsApp,
    };
    const cases: Array<[Array<Record<string, unknown>>, string]> = [
      [[admissionCheck], "exact-head Automation PR CI check is missing"],
      [
        [admissionCheck, versionHeadAutomationCheck({ conclusion: "failure" })],
        "canonical check did not complete successfully",
      ],
      [
        [admissionCheck, versionHeadAutomationCheck({ status: "in_progress", conclusion: null })],
        "canonical check did not complete successfully",
      ],
      [
        [
          admissionCheck,
          versionHeadAutomationCheck({
            external_id: versionHeadAutomationExternalId(pullNumber, "e6".repeat(20)),
          }),
        ],
        "not unique or not bound to the exact Version PR head",
      ],
      [
        [admissionCheck, versionHeadAutomationCheck(), versionHeadAutomationCheck({ id: 9 })],
        "not unique or not bound to the exact Version PR head",
      ],
      [
        [admissionCheck, versionHeadAutomationCheck({ head_sha: versionHeadMergeSha })],
        "canonical check is bound to another commit",
      ],
      [
        [admissionCheck, versionHeadAutomationCheck({ app: { slug: "impostor", id: 1 } })],
        "not owned by the official GitHub Actions app",
      ],
    ];
    for (const [sourceChecks, message] of cases) {
      await expect(admitVersionHead(versionHeadFixture({ sourceChecks }))).rejects.toThrow(message);
    }
  });

  test("rejects missing, red, or untrusted Automation PR CI runs", async () => {
    await expect(admitVersionHead(versionHeadFixture({ runs: [] }))).rejects.toThrow(
      "no successful Automation PR CI run exists at the Version base",
    );
    await expect(
      admitVersionHead(
        versionHeadFixture({ runs: [versionHeadRun(versionHeadRunId, { conclusion: "failure" })] }),
      ),
    ).rejects.toThrow("no successful Automation PR CI run exists at the Version base");
    await expect(admitVersionHead(versionHeadFixture({ listingTotalCount: 2 }))).rejects.toThrow(
      "Automation PR CI run listing is incomplete",
    );
    await expect(
      admitVersionHead(
        versionHeadFixture({
          runs: Array.from({ length: 11 }, (_, index) => versionHeadRun(versionHeadRunId + index)),
        }),
      ),
    ).rejects.toThrow("exceed the bounded listing");
    for (const overrides of [
      { head_branch: RELEASE_AUTOMATION_CONTRACT.versionBranch },
      { event: "push" },
      { head_sha: versionHeadSourceSha },
      { path: ".github/workflows/release.yml" },
      { head_repository: { full_name: "attacker/opengeni" } },
    ]) {
      await expect(
        admitVersionHead(
          versionHeadFixture({ runs: [versionHeadRun(versionHeadRunId, overrides)] }),
        ),
      ).rejects.toThrow("not the trusted main workflow at the Version base");
    }
  });

  test("rejects Automation PR CI that is not bound to the exact Version head", async () => {
    const reportJob = versionHeadJobIds(versionHeadRunId).report;
    for (const log of [
      versionHeadReportLog({ head: "e7".repeat(20) }),
      versionHeadReportLog({ pr: pullNumber + 1 }),
      versionHeadReportLog({ base: "e8".repeat(20) }),
    ]) {
      await expect(
        admitVersionHead(versionHeadFixture({ logsByJob: { [reportJob]: log } })),
      ).rejects.toThrow("no successful Automation PR CI run is bound to the exact Version PR head");
    }
    const run = { id: versionHeadRunId, run_attempt: versionHeadRunAttempt };
    await expect(
      admitVersionHead(
        versionHeadFixture({
          jobsByRun: {
            [versionHeadRunId]: versionHeadJobs(run, { report: { conclusion: "failure" } }),
          },
        }),
      ),
    ).rejects.toThrow("no successful Automation PR CI run is bound to the exact Version PR head");
  });

  test("rejects a bound Automation PR CI run that reports or contains a failure", async () => {
    const reportJob = versionHeadJobIds(versionHeadRunId).report;
    for (const log of [
      versionHeadReportLog({ conclusion: "failure" }),
      versionHeadReportLog({ kind: "source-admission" }),
      versionHeadReportLog({ error: true }),
    ]) {
      await expect(
        admitVersionHead(versionHeadFixture({ logsByJob: { [reportJob]: log } })),
      ).rejects.toThrow("does not record a successful exact-head completion");
    }
    // A second bound run that reports failure is never outvoted by a green one.
    const secondRunId = versionHeadRunId + 1;
    await expect(
      admitVersionHead(
        versionHeadFixture({
          runs: [versionHeadRun(), versionHeadRun(secondRunId)],
          logsByJob: {
            [versionHeadJobIds(secondRunId).report]: versionHeadReportLog({
              conclusion: "failure",
            }),
          },
        }),
      ),
    ).rejects.toThrow("does not record a successful exact-head completion");
  });

  test("rejects red, foreign, or other-attempt jobs in the bound Automation PR CI run", async () => {
    const run = { id: versionHeadRunId, run_attempt: versionHeadRunAttempt };
    const cases: Array<[Parameters<typeof versionHeadJobs>[1], string]> = [
      [{ required: { conclusion: "failure" } }, "is not successfully bound"],
      [{ required: { head_sha: versionHeadSourceSha } }, "is not successfully bound"],
      [{ admission: { conclusion: "skipped" } }, "is not successfully bound"],
      [{ admission: { run_attempt: 1 } }, "is not successfully bound"],
      [{ admission: { run_id: versionHeadRunId + 1 } }, "is not successfully bound"],
      [
        { report: { head_branch: RELEASE_AUTOMATION_CONTRACT.versionBranch } },
        "is not successfully bound",
      ],
      [{ reportSteps: [] }, "did not complete the exact-head check"],
      [
        {
          reportSteps: [
            {
              name: RELEASE_AUTOMATION_CONTRACT.checks.automationCiReportStep,
              status: "completed",
              conclusion: "skipped",
            },
          ],
        },
        "did not complete the exact-head check",
      ],
    ];
    for (const [overrides, message] of cases) {
      await expect(
        admitVersionHead(
          versionHeadFixture({
            jobsByRun: { [versionHeadRunId]: versionHeadJobs(run, overrides) },
          }),
        ),
      ).rejects.toThrow(message);
    }
    const jobs = versionHeadJobs(run);
    await expect(
      admitVersionHead(
        versionHeadFixture({
          jobsByRun: {
            [versionHeadRunId]: jobs.filter(
              (job) => job.name !== RELEASE_AUTOMATION_CONTRACT.checks.requiredSource[1],
            ),
          },
        }),
      ),
    ).rejects.toThrow("is not unique");
    await expect(
      admitVersionHead(
        versionHeadFixture({ jobsByRun: { [versionHeadRunId]: [...jobs, jobs.at(-1)!] } }),
      ),
    ).rejects.toThrow("is not unique");
  });

  test("rejects malformed, oversized, or ambiguous report-job logs", async () => {
    const reportJob = versionHeadJobIds(versionHeadRunId).report;
    const valid = versionHeadReportLog();
    const cases: Array<[string | Uint8Array, string]> = [
      [new Uint8Array([0xef, 0xbb, 0xbf, 0xff, 0xfe, 0x0a]), "not valid UTF-8"],
      [`${valid}not a framed runner line\n`, "framing is invalid"],
      [
        valid.replace(
          "##[group]Run node scripts/check-release-pr-automation.mjs",
          "##[group]Run bun",
        ),
        "lacks one exact-head completion step",
      ],
      [`${valid}${valid.replace(/^\uFEFF/, "")}`, "lacks one exact-head completion step"],
      [
        valid.replace(
          "  GITHUB_TOKEN: ***",
          "  GITHUB_TOKEN: ***\r\n2026-10-23T22:14:59.1Z   AUTOMATION_HEAD_SHA: x",
        ),
        "environment is malformed",
      ],
      [
        valid.replace("  AUTOMATION_HEAD_SHA:", "  AUTOMATION_HEAD:"),
        "does not record an exact-head completion",
      ],
      [
        "\uFEFF" + "x".repeat(RELEASE_AUTOMATION_CONTRACT.versionHead.maximumReportLogBytes + 1),
        "exceeds its size bound",
      ],
      ["", "job log is empty"],
    ];
    for (const [log, message] of cases) {
      await expect(
        admitVersionHead(versionHeadFixture({ logsByJob: { [reportJob]: log } })),
      ).rejects.toThrow(message);
    }
  });

  test("parses the provider report-job log framing with BOM, CRLF and ANSI styling", () => {
    const bytes = new TextEncoder().encode(versionHeadReportLog({ ansi: true }));
    expect(automationCiReportBinding(bytes)).toMatchObject({
      pullNumber,
      headSha: versionHeadSourceSha,
      baseSha: versionHeadBaseSha,
      checkKind: "automation-ci",
      checkConclusion: "success",
      clean: true,
    });
    expect(
      automationCiReportBinding(
        new TextEncoder().encode(versionHeadReportLog({ bom: false, error: true })),
      ),
    ).toMatchObject({ clean: false });
  });

  test("reads a directly served report log and refuses a non-HTTPS log location", async () => {
    const direct = versionHeadFixture({ logDelivery: "direct" });
    await expect(admitVersionHead(direct)).resolves.toMatchObject({
      mergeMethod: "merge-version-head",
    });
    const prefix = `/repos/${RELEASE_AUTOMATION_CONTRACT.repository}`;
    const logRequest = direct.requests.find(
      (request) =>
        request.path ===
        `${prefix}/actions/jobs/${versionHeadJobIds(versionHeadRunId).report}/logs`,
    );
    expect(logRequest?.authorized).toBe(true);
    expect(direct.requests.some((request) => request.path.startsWith("/job-logs/"))).toBe(false);

    const insecure = versionHeadFixture({ logDelivery: "insecure-redirect" });
    await expect(admitVersionHead(insecure)).rejects.toThrow("job log download must use HTTPS");
    expect(insecure.requests.some((request) => request.path.startsWith("/job-logs/"))).toBe(false);
  });

  test("rejects a changeset tree entry without a path", async () => {
    await expect(
      admitVersionHead(
        versionHeadFixture({
          changesetEntries: [{ mode: "100644", type: "blob", sha: "3".repeat(40) }],
        }),
      ),
    ).rejects.toThrow("Version-head .changeset entry path");
  });
});

describe("candidate source readiness at admission", () => {
  const prefix = `/repos/${RELEASE_AUTOMATION_CONTRACT.repository}`;
  const sourceSha = mergeSha;
  const productionSha = "70".repeat(20);
  const sourceTreeSha = "71".repeat(20);
  const changesetTreeSha = "72".repeat(20);
  const versionHead = "73".repeat(20);

  function readinessFixture(
    options: {
      productionSha?: string;
      compare?: Record<string, unknown>;
      parents?: string[];
      changesets?: Array<Record<string, unknown>> | null;
    } = {},
  ) {
    const requests: RequestRecord[] = [];
    const production = options.productionSha ?? productionSha;
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      requests.push({ method, path: url.pathname, query: url.searchParams });
      if (method !== "GET") return response({ message: "unexpected write" }, 500);
      if (url.pathname === `${prefix}/git/ref/heads/production`)
        return response({
          ref: "refs/heads/production",
          object: { type: "commit", sha: production },
        });
      if (url.pathname === `${prefix}/git/commits/${sourceSha}`)
        return response({
          sha: sourceSha,
          tree: { sha: sourceTreeSha },
          parents: (options.parents ?? [movingMainParentSha, versionHead]).map((sha) => ({ sha })),
        });
      if (url.pathname === `${prefix}/compare/${sourceSha}...${production}`)
        return response(
          options.compare ?? {
            status: "ahead",
            base_commit: { sha: sourceSha },
            merge_base_commit: { sha: sourceSha },
            ahead_by: 1,
            behind_by: 0,
            total_commits: 1,
          },
        );
      if (url.pathname === `${prefix}/git/trees/${sourceTreeSha}`)
        return response({
          sha: sourceTreeSha,
          truncated: false,
          tree: [
            { path: "package.json", mode: "100644", type: "blob", sha: "1".repeat(40) },
            ...(options.changesets === null
              ? []
              : [{ path: ".changeset", mode: "040000", type: "tree", sha: changesetTreeSha }]),
          ],
        });
      if (url.pathname === `${prefix}/git/trees/${changesetTreeSha}`)
        return response({
          sha: changesetTreeSha,
          truncated: false,
          tree: [
            { path: "README.md", mode: "100644", type: "blob", sha: "2".repeat(40) },
            { path: "config.json", mode: "100644", type: "blob", sha: "3".repeat(40) },
            ...(options.changesets ?? []),
          ],
        });
      return response({ message: `unexpected ${url.pathname}` }, 404);
    };
    return { fetchImpl, requests };
  }

  const readiness = (fixture: ReturnType<typeof readinessFixture>, env = approvalEnv()) =>
    verifyCandidateSourceReadiness({ env, fetchImpl: fixture.fetchImpl, logger: { log() {} } });

  test("accepts a promoted source without pending changesets, reading only", async () => {
    const fixture = readinessFixture();
    await expect(readiness(fixture)).resolves.toEqual({
      sourceSha,
      productionSha,
      sourceTreeSha,
    });
    await expect(readiness(readinessFixture({ productionSha: sourceSha }))).resolves.toEqual(
      expect.objectContaining({ productionSha: sourceSha }),
    );
    await expect(readiness(readinessFixture({ changesets: null }))).resolves.toBeDefined();
    expect(fixture.requests.every((request) => request.method === "GET")).toBe(true);
  });

  // Runs 44681572294, 44728655276, 45073266469 and 45667427192 were dispatched
  // before the promotion merged and failed only in the candidate job.
  test.each([
    {
      status: "diverged",
      base_commit: { sha: sourceSha },
      merge_base_commit: { sha: "6".repeat(40) },
      ahead_by: 3,
      behind_by: 1,
    },
    {
      status: "behind",
      base_commit: { sha: sourceSha },
      merge_base_commit: { sha: productionSha },
      ahead_by: 0,
      behind_by: 2,
    },
    {
      status: "ahead",
      base_commit: { sha: sourceSha },
      merge_base_commit: { sha: "6".repeat(40) },
      ahead_by: 1,
      behind_by: 0,
    },
  ])("refuses a source that production does not contain yet %#", async (compare) => {
    await expect(readiness(readinessFixture({ compare }))).rejects.toThrow(
      `release source ${sourceSha} is not in protected production ancestry yet ` +
        `(production is at ${productionSha}), and the candidate build refuses it. ` +
        "Promote it first: merge its main-to-production promotion PR with a merge commit",
    );
  });

  // Runs 44640791300 and 45207119273: a Version merge that also brought in
  // changesets merged to main after the Version base.
  test("refuses pending changesets without guessing a Version head from parents", async () => {
    const changesets = [
      { path: "brave-fox.md", mode: "100644", type: "blob", sha: "4".repeat(40) },
      { path: "calm-owl.md", mode: "100755", type: "blob", sha: "5".repeat(40) },
    ];
    const refusal = readiness(readinessFixture({ changesets }));
    await expect(refusal).rejects.toThrow(
      `release source ${sourceSha} still has 2 pending changeset(s) ` +
        "(.changeset/brave-fox.md, .changeset/calm-owl.md), and the candidate build refuses it. " +
        "Merge a fresh Version PR and release that Version source",
    );
    await expect(refusal).rejects.not.toThrow(versionHead);
    await expect(
      readiness(readinessFixture({ changesets, parents: [movingMainParentSha] })),
    ).rejects.toThrow("Merge a fresh Version PR");
  });

  test("counts changeset files the candidate build counts, and no others", async () => {
    await expect(
      readiness(
        readinessFixture({
          changesets: [
            { path: "linked.md", mode: "120000", type: "blob", sha: "4".repeat(40) },
            { path: "notes", mode: "040000", type: "tree", sha: "5".repeat(40) },
            { path: "notes.txt", mode: "100644", type: "blob", sha: "6".repeat(40) },
          ],
        }),
      ),
    ).resolves.toBeDefined();
  });

  test("keeps the dispatch identity checks and refuses the hotfix lane", async () => {
    await expect(
      readiness(readinessFixture(), approvalEnv({ GITHUB_REF: "refs/heads/main" })),
    ).rejects.toThrow("not running from the retained controller ref");
    await expect(
      readiness(readinessFixture(), approvalEnv({ RELEASE_LANE: "hotfix" })),
    ).rejects.toThrow("candidate source readiness applies only to lane=release");
  });

  // What the admission step runs: provenance first, then these refusals.
  test("lane=release admission refuses an unpromoted source after its provenance passes", async () => {
    const admission = (promoted: boolean) => {
      const approved = approvalFixture();
      const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === `${prefix}/git/ref/heads/production`)
          return response({
            ref: "refs/heads/production",
            object: { type: "commit", sha: productionSha },
          });
        if (url.pathname === `${prefix}/compare/${sourceSha}...${productionSha}`)
          return response(
            promoted
              ? {
                  status: "ahead",
                  base_commit: { sha: sourceSha },
                  merge_base_commit: { sha: sourceSha },
                  ahead_by: 1,
                  behind_by: 0,
                }
              : {
                  status: "diverged",
                  base_commit: { sha: sourceSha },
                  merge_base_commit: { sha: baseSha },
                  ahead_by: 2,
                  behind_by: 1,
                },
          );
        return approved.fetchImpl(input, init);
      };
      return admitReleaseCandidateSource({ env: approvalEnv(), fetchImpl, logger: { log() {} } });
    };
    await expect(admission(false)).rejects.toThrow(
      `release source ${sourceSha} is not in protected production ancestry yet`,
    );
    const admitted = await admission(true);
    expect(admitted.readiness).toEqual({ sourceSha, productionSha, sourceTreeSha: headTreeSha });
    expect(admitted.provenance).toEqual(
      await verifyApprovedMerge({
        env: approvalEnv(),
        fetchImpl: approvalFixture().fetchImpl,
        logger: { log() {} },
      }),
    );
  });

  // Admission knows the admitted PR, so it can name the exact head to release.
  test("lane=release admission names the admitted PR's exact head for pending changesets", async () => {
    const admission = (mergeMethod: "merge" | "moving-main-squash") => {
      const approved = approvalFixture({ mergeMethod });
      const sourceTree = mergeMethod === "merge" ? headTreeSha : movingMainSourceTreeSha;
      const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === `${prefix}/git/ref/heads/production`)
          return response({
            ref: "refs/heads/production",
            object: { type: "commit", sha: sourceSha },
          });
        // Only the readiness check lists the source root without recursion.
        if (url.pathname === `${prefix}/git/trees/${sourceTree}` && !url.searchParams.size)
          return response({
            sha: sourceTree,
            truncated: false,
            tree: [{ path: ".changeset", mode: "040000", type: "tree", sha: changesetTreeSha }],
          });
        if (url.pathname === `${prefix}/git/trees/${changesetTreeSha}`)
          return response({
            sha: changesetTreeSha,
            truncated: false,
            tree: [{ path: "late.md", mode: "100644", type: "blob", sha: "4".repeat(40) }],
          });
        return approved.fetchImpl(input, init);
      };
      return admitReleaseCandidateSource({ env: approvalEnv(), fetchImpl, logger: { log() {} } });
    };
    await expect(admission("merge")).rejects.toThrow(
      `If PR #${pullNumber} is a Version PR whose merge also brought in changesets merged to ` +
        `main after its Version base, dispatch source_sha=${headSha} (its exact head, the ` +
        "Version-head lane) instead; otherwise merge a fresh Version PR",
    );
    await expect(admission("moving-main-squash")).rejects.toThrow(
      "(.changeset/late.md), and the candidate build refuses it. Merge a fresh Version PR",
    );
  });
});

describe("workflow contracts", () => {
  const releaseText = readFileSync(releaseWorkflowPath, "utf8");
  const ciText = readFileSync(ciWorkflowPath, "utf8");
  const sealText = readFileSync(sealWorkflowPath, "utf8");
  const retainControllerText = readFileSync(retainControllerWorkflowPath, "utf8");
  const releaseSourceAdmissionText = readFileSync(releaseSourceAdmissionPath, "utf8");
  const releasePublicationAdmissionText = readFileSync(releasePublicationAdmissionPath, "utf8");
  const releaseAutomationText = [
    releaseAutomationPath,
    ...new Bun.Glob("check-release-pr-automation/*.mjs").scanSync({
      cwd: import.meta.dir,
      absolute: true,
    }),
  ]
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  const sourceAdmissionHelperText = readFileSync(sourceAdmissionHelperPath, "utf8");
  const release = Bun.YAML.parse(releaseText) as any;
  const ci = inlineReusableJobs(Bun.YAML.parse(ciText) as any);
  const seal = Bun.YAML.parse(sealText) as any;
  const retainController = Bun.YAML.parse(retainControllerText) as any;

  test("the release-source admission step also runs the candidate build's source refusals", () => {
    expect(releaseSourceAdmissionText).toContain(
      "run: node scripts/check-release-pr-automation.mjs verify-approved-merge",
    );
    expect(releaseAutomationText).toContain(
      'if (command === "verify-approved-merge") {\n' +
        "    const { provenance: result } = await admitReleaseCandidateSource({ env });",
    );
    // Admission mirrors these two candidate-job git rules through the API.
    const candidateText = readFileSync(
      join(root, ".github/workflows/release-candidate.yml"),
      "utf8",
    );
    expect(candidateText).toContain('git merge-base --is-ancestor "$SOURCE_SHA" origin/production');
    expect(candidateText).toContain(
      "find .changeset -maxdepth 1 -type f -name '*.md' ! -name README.md",
    );
  });

  test("substantive CI work remains selectable through skipped dependencies but stops on cancellation", () => {
    const reports = new Set(["test", "images", "automation-report"]);
    const needs = {
      plan: {
        result: "success",
        outputs: {
          mode: "full",
          unit_count: "1",
          integration_count: "1",
          e2e_count: "1",
          browser_lane_count: "1",
          browserd_real_e2e: "true",
          build_count: "1",
          artifact_runtime_required: "true",
          fault_injection: "true",
          bake_images: "true",
        },
      },
      "automation-admission": { result: "skipped" },
      "main-ci-cadence": { result: "skipped" },
      "batch-receipt": { result: "skipped" },
      "artifact-runtime": { result: "success" },
      "release-image-validation": { result: "success" },
      "api-agent-bake": { result: "success" },
    };
    for (const [name, job] of Object.entries(ci.jobs) as [string, { if: string }][]) {
      if (
        reports.has(name) ||
        [
          "automation-admission",
          "main-ci-cadence",
          "batch-receipt",
          "merge-content",
          "full-green",
          // Batch-only by design; asserted with the release-image gate below.
          "batch-api-image",
          // Main-push publication only; asserted in speaker-models-workflow-contract.test.ts.
          "speaker-models",
          // Exact-main-push-only by design; asserted with the release-image
          // gate below.
          "api-agent-bake",
          // Main-push provenance only; asserted in release-image-workflow-contract.test.ts.
          "canary-image-provenance",
        ].includes(name)
      )
        continue;
      // Execute the checked-in boolean predicate with GitHub's documented
      // status-function values, including an unrelated skipped dependency.
      const expression = job.if
        .slice(3, -2)
        .replace(/needs\.([a-z-]+)/g, (_match, key: string) => `needs[${JSON.stringify(key)}]`);
      const selectWith = new Function(
        "github",
        "needs",
        "always",
        "cancelled",
        "startsWith",
        `return (${expression});`,
      ) as (
        github: { event_name: string; ref?: string },
        needs: object,
        always: () => boolean,
        cancelled: () => boolean,
        startsWith: (value: string, prefix: string) => boolean,
      ) => boolean;
      const select = (
        ...args: [{ event_name: string; ref?: string }, object, () => boolean, () => boolean]
      ) => selectWith(...args, (value, prefix) => String(value).startsWith(prefix));
      for (const event of ["pull_request", "push", "schedule", "workflow_dispatch"]) {
        needs["automation-admission"].result =
          event === "workflow_dispatch" ? "success" : "skipped";
        expect(
          select(
            { event_name: event, ref: event === "push" ? "refs/heads/main" : "refs/heads/feature" },
            needs,
            () => true,
            () => false,
          ),
          `${name}/${event}`,
        ).toBe(true);
        expect(
          select(
            { event_name: event, ref: event === "push" ? "refs/heads/main" : "refs/heads/feature" },
            needs,
            () => true,
            () => true,
          ),
          `${name}/${event}/cancelled`,
        ).toBe(false);
      }
      needs["automation-admission"].result = "failure";
      expect(
        select(
          { event_name: "workflow_dispatch" },
          needs,
          () => true,
          () => false,
        ),
        `${name}/admission`,
      ).toBe(false);
    }
  });

  test("a main push requests release-image approval only after every non-image lane passed", () => {
    const gate = ci.jobs["release-image-validation"];
    const api = ci.jobs["api-image"];
    // Pre-image validation depends on every non-image lane the final aggregate
    // checks, and on nothing that depends on an image (no cycle through the
    // final aggregates).
    // The aggregate's batch-receipt need only skips an intermediate batch member.
    // The orchestrator fault-injection lane gates the final aggregate only,
    // never the image build (scripts/ci/github-pr-ci-workflow.test.ts).
    const nonImageLanes = (ci.jobs.test.needs as string[]).filter(
      (need) =>
        need !== "images" && need !== "batch-receipt" && need !== "orchestrator-fault-injection",
    );
    expect(gate.needs).toEqual(["automation-admission", ...nonImageLanes]);
    const dependsOnImage = (job: string, seen = new Set<string>()): boolean => {
      if (seen.has(job)) return false;
      seen.add(job);
      const needs = [ci.jobs[job].needs ?? []].flat() as string[];
      return needs.some(
        (need) => need === "images" || need.endsWith("-image") || dependsOnImage(need, seen),
      );
    };
    expect(dependsOnImage("release-image-validation")).toBe(false);
    expect(api.needs).toEqual([
      "automation-admission",
      "plan",
      "artifact-runtime",
      "release-image-validation",
      "api-agent-bake",
    ]);
    // The canary agent compiles before approval, beside the lanes it does not
    // wait for, and never depends on an image.
    const bake = ci.jobs["api-agent-bake"];
    expect(bake.needs).toEqual(["automation-admission", "plan"]);
    expect(bake.environment).toBeUndefined();
    expect(dependsOnImage("api-agent-bake")).toBe(false);
    // Only the API image has a protected environment, and the protected
    // public-release lane is exactly the main push.
    expect(api.environment).toBe(
      "${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && 'public-release' || 'ci-build' }}",
    );
    const lane = gate.steps.find((step: any) => step.name === "Require every non-image CI lane");
    expect(lane.run).toContain("--argjson preImage true");
    expect(lane.run).toContain("-f scripts/ci/required-results.jq");
    expect(lane.env.RESULTS).toBe("${{ toJSON(needs) }}");
    expect(
      ci.jobs.test.steps.find((step: any) => step.name === "Require every split CI lane").run,
    ).toContain("--argjson preImage false");
    // The five direct full-green prerequisites are unchanged.
    expect(ci.jobs["full-green"].needs).toEqual([
      "plan",
      "test",
      "deployment",
      "images",
      "merge-content",
    ]);

    const evaluate = (
      expression: string,
      github: { event_name: string; ref: string },
      needs: Record<string, unknown>,
      cancelled = false,
    ) =>
      (
        new Function(
          "github",
          "needs",
          "always",
          "cancelled",
          "startsWith",
          `return (${expression
            .slice(3, -2)
            .replace(/needs\.([a-z-]+)/g, (_m, key: string) => `needs[${JSON.stringify(key)}]`)});`,
        ) as (...args: unknown[]) => boolean
      )(
        github,
        needs,
        () => true,
        () => cancelled,
        (value: string, prefix: string) => value.startsWith(prefix),
      );
    const plan = {
      result: "success",
      outputs: { bake_images: "true", mode: "full" },
    };
    const needsWith = (event: string, gateResult: string, bakeResult = "success") => ({
      plan,
      "automation-admission": { result: event === "workflow_dispatch" ? "success" : "skipped" },
      "artifact-runtime": { result: "success" },
      "release-image-validation": { result: gateResult },
      "api-agent-bake": { result: bakeResult },
    });
    const mainPush = { event_name: "push", ref: "refs/heads/main" };
    expect(evaluate(api.if, mainPush, needsWith("push", "success"))).toBe(true);
    for (const gateResult of ["failure", "cancelled", "skipped"]) {
      expect(evaluate(api.if, mainPush, needsWith("push", gateResult)), gateResult).toBe(false);
    }
    // A main push never requests approval without both unsigned bakes.
    for (const bakeResult of ["failure", "cancelled", "skipped"]) {
      expect(evaluate(api.if, mainPush, needsWith("push", "success", bakeResult)), bakeResult).toBe(
        false,
      );
    }
    const bakeNeeds = { plan, "automation-admission": { result: "skipped" } };
    expect(evaluate(bake.if, mainPush, bakeNeeds)).toBe(true);
    expect(evaluate(bake.if, mainPush, bakeNeeds, true)).toBe(false);
    expect(evaluate(api.if, mainPush, needsWith("push", "success"), true)).toBe(false);
    // Credential-free builds keep building after validation settles, so their
    // run still reports image build health exactly as before.
    for (const github of [
      { event_name: "push", ref: "refs/heads/production" },
      { event_name: "pull_request", ref: "refs/pull/1/merge" },
      { event_name: "schedule", ref: "refs/heads/main" },
      { event_name: "workflow_dispatch", ref: "refs/heads/main" },
    ]) {
      // They never bake or sign an agent.
      expect(
        evaluate(bake.if, github, {
          plan,
          "automation-admission": {
            result: github.event_name === "workflow_dispatch" ? "success" : "skipped",
          },
        }),
        `${github.event_name}/${github.ref}/bake`,
      ).toBe(false);
      for (const gateResult of ["success", "failure", "skipped"]) {
        expect(
          evaluate(api.if, github, needsWith(github.event_name, gateResult, "skipped")),
          `${github.event_name}/${github.ref}/${gateResult}`,
        ).toBe(true);
      }
    }
    // A batch candidate has no approval to order: the gate is skipped and the
    // API image builds beside the lanes; the final aggregates still require
    // every lane and image before the batcher lands it. A job starts only once
    // every job it needs settled, even a skipped one, so the batch build is a
    // separate job that does not need the gate.
    const batchPush = { event_name: "push", ref: "refs/heads/batch/0123456789ab" };
    expect(
      evaluate(gate.if, batchPush, { plan, "automation-admission": { result: "skipped" } }),
    ).toBe(false);
    expect(
      evaluate(bake.if, batchPush, { plan, "automation-admission": { result: "skipped" } }),
    ).toBe(false);
    expect(evaluate(api.if, batchPush, needsWith("push", "skipped"))).toBe(false);
    expect(api.environment).not.toContain("batch/");
    const batchApi = ci.jobs["batch-api-image"];
    expect(batchApi.needs).toEqual(["plan", "artifact-runtime"]);
    expect(batchApi.environment).toBe("ci-build");
    const batchNeeds = { plan, "artifact-runtime": { result: "success" } };
    expect(evaluate(batchApi.if, batchPush, batchNeeds)).toBe(true);
    expect(evaluate(batchApi.if, batchPush, batchNeeds, true)).toBe(false);
    expect(
      evaluate(batchApi.if, batchPush, {
        ...batchNeeds,
        "artifact-runtime": { result: "failure" },
      }),
    ).toBe(false);
    for (const github of [
      mainPush,
      { event_name: "push", ref: "refs/heads/production" },
      { event_name: "pull_request", ref: "refs/pull/1/merge" },
      { event_name: "schedule", ref: "refs/heads/main" },
      { event_name: "workflow_dispatch", ref: "refs/heads/main" },
    ]) {
      expect(evaluate(batchApi.if, github, batchNeeds), `${github.event_name}/${github.ref}`).toBe(
        false,
      );
    }
    const batchApiBuild = batchApi.steps.find((step: any) => step.id === "api_image");
    expect(batchApiBuild.with.push).toBe(false);
    expect(batchApiBuild.with.file).toBe(
      api.steps.find((step: any) => step.id === "api_image").with.file,
    );
    expect(batchApiBuild.with.target).toBe("api");
    expect(ci.jobs.images.needs).toContain("batch-api-image");
    expect(
      ci.jobs.images.steps.find((step: any) => step.name === "Require every workload image build")
        .env.API_IMAGE_RESULT,
    ).toBe(
      "${{ startsWith(github.ref, 'refs/heads/batch/') && needs.batch-api-image.result || needs.api-image.result }}",
    );
    // The gate itself runs after failed or skipped lanes so it can fail
    // closed, but never in a cancelled run or after failed admission.
    const gateNeeds = { plan, "automation-admission": { result: "skipped" } };
    expect(evaluate(gate.if, mainPush, gateNeeds)).toBe(true);
    expect(evaluate(gate.if, mainPush, gateNeeds, true)).toBe(false);
    expect(
      evaluate(gate.if, mainPush, {
        ...gateNeeds,
        plan: { ...plan, outputs: { ...plan.outputs, bake_images: "false" } },
      }),
    ).toBe(false);
    expect(
      evaluate(
        gate.if,
        { event_name: "workflow_dispatch", ref: "refs/heads/main" },
        { plan, "automation-admission": { result: "failure" } },
      ),
    ).toBe(false);
  });

  test("cancellation preserves bounded final reports and diagnostic cleanup", () => {
    for (const name of ["test", "images", "automation-report"]) {
      expect(ci.jobs[name].if).toContain("always()");
      expect(ci.jobs[name]["timeout-minutes"]).toBe(10);
    }
    expect(
      ci.jobs.test.steps.find((step: any) => step.name === "Require every split CI lane").run,
    ).toContain("scripts/ci/required-results.jq");
    expect(
      ci.jobs["automation-report"].steps.find(
        (step: any) => step.name === "Complete exact-head automation CI check",
      ).env.AUTOMATION_CHECK_CONCLUSION,
    ).toContain("&& 'success' || 'failure'");
    expect(
      ci.jobs["browser-acceptance"].steps.filter((step: any) => step.if?.includes("always()"))
        .length,
    ).toBeGreaterThan(0);
  });

  test("uses only the scoped token for Changesets and grants narrow dispatch rights", () => {
    expect(releaseText).not.toContain("RELEASE_PAT");
    const versionChangesets = release.jobs.version.steps.find(
      (step: any) => step.uses === "changesets/action@a45c4d594aa4e2c509dc14a9f2b3b67ba3780d0d",
    );
    const publishChangesets = release.jobs.publish.steps.find(
      (step: any) => step.id === "changesets",
    );
    expect(versionChangesets.env.GITHUB_TOKEN).toBe("${{ github.token }}");
    expect(publishChangesets.env.GITHUB_TOKEN).toBe("${{ github.token }}");
    expect(release.jobs.version.permissions).toEqual({
      contents: "write",
      "pull-requests": "write",
      actions: "write",
    });
    expect(release.jobs.publish.permissions["pull-requests"]).toBe("read");
  });

  test("dispatches trusted main CI and preserves ordinary plus scheduled safety events", () => {
    const dispatch = release.jobs.version.steps.find(
      (step: any) => step.name === "Dispatch exact-head Version PR CI",
    );
    expect(dispatch.run).toContain("dispatch-version-ci");
    expect(release.jobs.version.if).toBe(
      "${{ github.event_name == 'push' && vars.VERSION_PR_ON_PUSH == 'true' }}",
    );
    expect(ci.on.push.branches).toEqual(["main", "production", "batch/**", "hotfix-build/**"]);
    expect(ci.on.pull_request).not.toBeUndefined();
    expect(ci.on.schedule).toEqual([{ cron: "0 3 * * 1" }]);
    expect(ci.on.workflow_dispatch.inputs).toEqual(
      expect.objectContaining({
        automation_pr_number: expect.objectContaining({ required: true }),
        automation_head_sha: expect.objectContaining({ required: true }),
        automation_base_sha: expect.objectContaining({ required: true }),
        source_release_run_id: expect.objectContaining({ required: true }),
        source_release_run_attempt: expect.objectContaining({ required: true }),
      }),
    );
    expect(release.on.schedule).toBeUndefined();
    expect(ci.jobs.deployment.if).toBe(
      "${{ !cancelled() && needs.plan.result == 'success' && (needs.plan.outputs.mode != 'docs' || needs.plan.outputs.bake_images == 'true') && (github.event_name != 'workflow_dispatch' || needs.automation-admission.result == 'success') }}",
    );
    expect(ci.jobs.images.if).toBe(
      "${{ always() && needs.plan.result == 'success' && needs.plan.outputs.bake_images == 'true' && (github.event_name != 'workflow_dispatch' || needs.automation-admission.result == 'success') }}",
    );
    const imageLeaves = [
      "api-image",
      "worker-image",
      "web-image",
      "artifact-materializer-image",
      "artifact-outbox-dispatcher-image",
      "app-runtime-image",
      "relay-image",
      "sandbox-image",
    ];
    for (const jobName of [
      "worker-image",
      "web-image",
      "artifact-outbox-dispatcher-image",
      "app-runtime-image",
      "relay-image",
    ]) {
      expect(ci.jobs[jobName].if).toBe(ci.jobs.images.if.replace("always()", "!cancelled()"));
    }
    for (const jobName of ["api-image", "artifact-materializer-image", "sandbox-image"]) {
      expect(ci.jobs[jobName].if).toContain("needs.plan.outputs.bake_images == 'true'");
    }
    for (const jobName of ["api-image", "artifact-materializer-image"]) {
      expect(ci.jobs[jobName].if).toContain("needs.artifact-runtime.result == 'success'");
    }
    // The sandbox image waits for the artifact runtime inside the job.
    expect(ci.jobs["sandbox-image"].if).toContain(
      "needs.plan.outputs.artifact_runtime_required == 'true'",
    );
    const imageSteps = imageLeaves.flatMap((jobName) =>
      ci.jobs[jobName].steps.filter((candidate: any) => candidate.with?.push),
    );
    expect(imageSteps.map((step: any) => step.name)).toEqual([
      "Build API image",
      "Build worker image",
      "Build web image",
      "Build artifact materializer image",
      "Build artifact outbox dispatcher image",
      "Build app runtime image",
      "Build relay image",
      "Build headless sandbox image",
    ]);
    for (const imageStep of imageSteps)
      expect(imageStep.with.push).toBe(
        "${{ github.event_name == 'push' && github.ref == 'refs/heads/main' }}",
      );
  });

  test("keeps admission least-privilege and candidate execution exact-head-bound", () => {
    expect(ci.permissions).toEqual({ contents: "read" });
    const admission = ci.jobs["automation-admission"];
    const report = ci.jobs["automation-report"];
    expect(admission.permissions).toEqual({
      actions: "read",
      checks: "write",
      contents: "write",
      "pull-requests": "read",
    });
    expect(ciText).not.toContain("pull-requests: write");
    expect(ciText).not.toMatch(/pulls\/.+\/reviews/);
    const exactSelectorJobs = new Set([
      "deployment",
      "api-image",
      "worker-image",
      "web-image",
      "artifact-materializer-image",
      "artifact-outbox-dispatcher-image",
      "app-runtime-image",
      "relay-image",
      "sandbox-image",
      "images",
    ]);
    for (const jobName of [
      "plan",
      "source-contracts",
      "unit-shards",
      "integration-shards",
      "e2e-shards",
      "test-suite",
      "sandbox-acceptance",
      "browser-acceptance",
      "browserd-real-e2e",
      "package-contracts",
      "test",
      "deployment",
      "api-image",
      "worker-image",
      "web-image",
      "artifact-materializer-image",
      "artifact-outbox-dispatcher-image",
      "app-runtime-image",
      "relay-image",
      "sandbox-image",
      "images",
    ]) {
      const checkout = ci.jobs[jobName].steps.find(
        (step: any) => step.uses === "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
      );
      expect(checkout.with.ref).toBe(
        exactSelectorJobs.has(jobName)
          ? "${{ github.event_name == 'workflow_dispatch' && inputs.automation_head_sha || github.event_name == 'pull_request' && github.event.pull_request.head.sha || github.sha }}"
          : "${{ github.event_name == 'workflow_dispatch' && inputs.automation_head_sha || github.event.pull_request.head.sha || github.sha }}",
      );
      expect(checkout.with["persist-credentials"]).toBe(false);
    }
    expect(admission.steps[0].uses).toBe(
      "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    );
    expect(admission.steps[0].with).toEqual(
      expect.objectContaining({
        ref: "${{ github.sha }}",
        "persist-credentials": false,
      }),
    );
    expect(admission.steps.find((step: any) => step.name === "Set up Bun").uses).toBe(
      "oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6",
    );
    expect(report.steps[0].uses).toBe("actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1");
    expect(report.steps[0].with["persist-credentials"]).toBe(false);
    expect(admission.env).not.toHaveProperty("GITHUB_TOKEN");
    expect(report.env).not.toHaveProperty("GITHUB_TOKEN");
    expect(
      admission.steps
        .filter((step: any) => step.env?.GITHUB_TOKEN)
        .map((step: any) => [step.name, step.env.GITHUB_TOKEN]),
    ).toEqual([
      ["Begin exact-head automation checks", "${{ github.token }}"],
      ["Admit trusted dispatch and exact source tree", "${{ github.token }}"],
      ["Yield Version validation to main and batch CI", "${{ github.token }}"],
      ["Complete exact-head source-admission check", "${{ github.token }}"],
    ]);
    expect(
      report.steps
        .filter((step: any) => step.env?.GITHUB_TOKEN)
        .map((step: any) => [step.name, step.env.GITHUB_TOKEN]),
    ).toEqual([["Complete exact-head automation CI check", "${{ github.token }}"]]);
  });

  test("shards selected work while preserving current acceptance and full-mode safety gates", () => {
    const plan = ci.jobs.plan;
    expect(plan.name).toBe("Explain change impact");
    // main-ci-cadence and batch-receipt are push-to-main only; plan tolerates
    // their skipped results and stops when a push is deferred.
    expect(plan.needs).toEqual(["automation-admission", "main-ci-cadence", "batch-receipt"]);
    expect(plan.if).toBe(
      "${{ !cancelled() && needs.main-ci-cadence.result != 'failure' && !(needs.batch-receipt.result == 'success' && needs.batch-receipt.outputs.kind == 'intermediate') && !(github.event_name == 'pull_request' && github.head_ref == 'main' && github.base_ref == 'production') && (github.event_name != 'workflow_dispatch' || needs.automation-admission.result == 'success') }}",
    );
    expect(plan.outputs).toEqual(
      expect.objectContaining({
        mode: "${{ steps.plan.outputs.mode }}",
        unit_count: "${{ steps.plan.outputs.unit_count }}",
        integration_count: "${{ steps.plan.outputs.integration_count }}",
        e2e_count: "${{ steps.plan.outputs.e2e_count }}",
        browser_lane_count: "${{ steps.plan.outputs.browser_lane_count }}",
        artifact_runtime_required: "${{ steps.plan.outputs.artifact_runtime_required }}",
        build_count: "${{ steps.plan.outputs.build_count }}",
        unit_matrix: "${{ steps.plan.outputs.unit_matrix }}",
        integration_matrix: "${{ steps.plan.outputs.integration_matrix }}",
        e2e_matrix: "${{ steps.plan.outputs.e2e_matrix }}",
        browser_lane_matrix: "${{ steps.plan.outputs.browser_lane_matrix }}",
      }),
    );
    const planScript = plan.steps.find((step: any) => step.id === "plan").run;
    expect(planScript).toContain('bun scripts/ci/impact.ts --base "$BASE_SHA" --head "$HEAD_SHA"');
    expect(planScript).toContain("bun scripts/ci/impact.ts --full --output impact-plan.json");
    expect(planScript).toContain(
      "unit_matrix=$(matrix \"$(jq '.unitTests | length' impact-plan.json)\" 14)",
    );

    const source = ci.jobs["source-contracts"];
    expect(source.needs).toEqual(["automation-admission", "plan"]);
    const sourceInstallIndex = source.steps.findIndex(
      (step: any) => step.name === "Install dependencies",
    );
    const sourceInstall = source.steps[sourceInstallIndex];
    expect(sourceInstall.run.trim().split("\n")).toEqual([
      "bun install --frozen-lockfile --ignore-scripts",
      "bun scripts/workflow-execution-graph.ts --git-tree 'HEAD^{tree}'",
    ]);
    const beforeInstall = source.steps.slice(0, sourceInstallIndex).filter((step: any) => step.run);
    expect(beforeInstall.map((step: any) => step.name)).toEqual([
      "Restore complete checkout history without listing refs",
    ]);
    expect(beforeInstall[0]?.run).toContain("git fetch --quiet");
    expect(beforeInstall[0]?.run).toContain(">/dev/null 2>&1");
    for (const stepName of [
      "Validate changeset release plan",
      "Profile impacted TypeScript 7 projects",
      "Run exactly the explained source guards",
      "Impact, resource, and profiling contracts",
      "Upload source-contract resource profiles",
    ]) {
      expect(source.steps.some((step: any) => step.name === stepName)).toBe(true);
    }
    const releasePlan = source.steps.find(
      (step: any) => step.name === "Validate changeset release plan",
    ).run;
    expect(releasePlan).toContain('version_base_ref="$AUTOMATION_BASE_SHA"');
    expect(releasePlan).toContain('git worktree add --detach "$expected" "$version_base_ref"');
    expect(releasePlan).not.toContain(
      '[ "$(git rev-parse refs/remotes/origin/main)" = "$AUTOMATION_BASE_SHA" ]',
    );
    expect(
      source.steps.find((step: any) => step.name === "Profile impacted TypeScript 7 projects").run,
    ).toContain("scripts/ci/run-typecheck-plan.ts");
    expect(
      source.steps.find((step: any) => step.name === "Run exactly the explained source guards").run,
    ).toContain("scripts/ci/run-guards-plan.ts");

    for (const jobName of [
      "source-contracts",
      "unit-shards",
      "integration-shards",
      "e2e-shards",
      "test-suite",
      "sandbox-acceptance",
      "browser-acceptance",
      "package-contracts",
      "deployment",
    ]) {
      const setup = ci.jobs[jobName].steps.find((step: any) => step.name === "Set up Bun");
      expect(setup.with).toEqual({ "bun-version-file": ".bun-version" });
    }

    const shards = ci.jobs["unit-shards"];
    expect(shards.name).toBe("Unit tests (shard ${{ matrix.number }}/${{ matrix.total }})");
    expect(shards.needs).toEqual(["automation-admission", "plan"]);
    expect(shards.if).not.toContain("github.event_name == 'pull_request'");
    expect(shards.if).toContain("needs.plan.outputs.unit_count != '0'");
    expect(shards.strategy).toEqual({
      "fail-fast": false,
      matrix: {
        include: "${{ fromJSON(needs.plan.outputs.unit_matrix) }}",
      },
    });
    const shardStep = shards.steps.find((step: any) => step.name === "Unit test shard");
    expect(shardStep.env).toEqual({
      OPENGENI_REQUIRE_REAL_DB: "1",
      OPENGENI_PROFILE_NATURAL_SETTLE_MS: "7000",
    });
    expect(shardStep.run).toContain("scripts/ci/profile-command.ts");
    expect(shardStep.run).toContain("scripts/ci/run-unit-shard.ts");

    const integration = ci.jobs["integration-shards"];
    expect(integration.strategy.matrix.include).toBe(
      "${{ fromJSON(needs.plan.outputs.integration_matrix) }}",
    );
    expect(
      integration.steps.find((step: any) => step.name.startsWith("Run real PostgreSQL")).run,
    ).toContain("scripts/ci/run-test-shard.ts --plan impact-plan.json --tier integration");

    const e2e = ci.jobs["e2e-shards"];
    expect(e2e.strategy.matrix.include).toBe("${{ fromJSON(needs.plan.outputs.e2e_matrix) }}");
    expect(e2e.if).toContain("needs.plan.outputs.e2e_count != '0'");
    expect(
      e2e.steps.find((step: any) => step.name === "Run exactly the impacted E2E tests").run,
    ).toContain("scripts/ci/run-test-shard.ts --plan impact-plan.json --tier e2e");
    expect(
      e2e.steps.find((step: any) => step.name === "Install pinned browser runtimes"),
    ).toMatchObject({
      uses: "./.github/actions/playwright-browsers",
      with: { browsers: "chromium firefox webkit" },
    });

    for (const jobName of ["e2e-shards", "browser-acceptance", "package-contracts"]) {
      const aptStabilizer = ci.jobs[jobName].steps.find(
        (step: any) => step.name === "Stabilize Ubuntu package downloads",
      );
      expect(aptStabilizer.run).toContain(
        "https://azure.archive.ubuntu.com/ubuntu|https://archive.ubuntu.com/ubuntu",
      );
      expect(aptStabilizer.run).toContain('Acquire::Retries "3";');
      expect(aptStabilizer.run).toContain('Acquire::http::Timeout "30";');
      expect(aptStabilizer.run).toContain('Acquire::https::Timeout "30";');
    }

    const expectedGateNames = {
      "test-suite": ["React warning-free test gate", "Recovery integration regressions"],
      "sandbox-acceptance": [
        "Real workspace capture and sandbox acceptance",
        "Real channel and rig acceptance",
      ],
      "browser-acceptance": [
        "Stabilize Ubuntu package downloads",
        "Install pinned lane browser runtimes",
        "Browser account session-set acceptance",
        "Editable artifact browser acceptance",
        "Install pinned artifact native toolchain",
        "Editable artifact full-stack browser acceptance",
        "Codex quota and entitlement browser acceptance",
        "Queue surface browser acceptance",
        "Long user-message disclosure browser acceptance",
        "Timeline pagination and tip-follow browser regressions",
        "Public realtime SDK demo browser acceptance",
        "Session pin browser acceptance",
        "Responsive knowledge surfaces browser acceptance",
        "Organization onboarding lifecycle acceptance",
        "Workbench browser acceptance",
        "Upload browser account acceptance evidence",
        "Upload session pin visual evidence",
        "Upload Codex quota visual evidence",
        "Upload responsive knowledge-surface evidence",
        "Upload organization onboarding evidence",
        "Upload workbench visual evidence",
        "Upload editable artifact visual evidence",
      ],
      "package-contracts": [
        "Install pinned artifact-kernel build toolchain",
        "Production native artifact contracts",
        "Build client packages (contracts + SDK + React)",
        "Reproduce committed modality WASM packages from clean Rust sources",
        "Stabilize Ubuntu package downloads",
        "Install Chromium for packed WASM package proof",
        "Packed SDK Worker and modality WASM packages",
        "Publish closure guard",
        "Clean published consumer",
        "Runtime embedding consumer",
        "Portable ogtool package",
        "Build React demo harness",
        "Web bundle budget",
      ],
    } as const;
    for (const [jobName, gateNames] of Object.entries(expectedGateNames)) {
      expect(ci.jobs[jobName].needs).toEqual(["automation-admission", "plan"]);
      for (const gateName of gateNames) {
        expect(ci.jobs[jobName].steps.some((step: any) => step.name === gateName)).toBe(true);
      }
    }
    expect(
      ci.jobs["package-contracts"].steps.find(
        (step: any) => step.name === "Build client packages (contracts + SDK + React)",
      ).run,
    ).toContain("scripts/ci/run-build-plan.ts");

    const browser = ci.jobs["browser-acceptance"];
    const expectedBrowserGates = new Map([
      [
        "Browser account session-set acceptance",
        {
          lane: "accounts",
          run: 'bun test --max-concurrency=1 --timeout 180000 \\\n  ./packages/db/test/managed-auth-session-sets.test.ts \\\n  ./apps/api/test/managed-auth-session-sets.integration.test.ts\nif [ "$OPENGENI_ACCOUNT_BROWSER_ENGINE" = "chromium" ]; then\n  bun scripts/run-browser-e2e.ts ./test/e2e/browser-account-request-observation.browser.e2e.ts\nfi\nbun scripts/run-browser-e2e.ts \\\n  ./test/e2e/browser-accounts-acceptance.e2e.ts\n',
        },
      ],
      [
        "Codex quota and entitlement browser acceptance",
        {
          lane: "interaction",
          run: "bun scripts/run-browser-e2e.ts ./test/e2e/codex-overview.e2e.ts",
        },
      ],
      [
        "Queue surface browser acceptance",
        {
          lane: "interaction",
          run: "bun scripts/run-browser-e2e.ts ./test/e2e/queue-surface.browser.e2e.ts",
        },
      ],
      [
        "Long user-message disclosure browser acceptance",
        {
          lane: "interaction",
          run: "bun scripts/run-browser-e2e.ts ./test/e2e/user-message-disclosure.browser.e2e.ts",
        },
      ],
      [
        "Timeline pagination and tip-follow browser regressions",
        {
          lane: "interaction",
          run:
            [
              "bun scripts/run-browser-e2e.ts \\",
              "  ./test/e2e/timeline-scroll.browser.e2e.ts \\",
              "  ./test/e2e/timeline-tip-follow.browser.e2e.ts \\",
              "  ./test/e2e/timeline-exchange-fold.browser.e2e.ts",
            ].join("\n") + "\n",
        },
      ],
      [
        "Public realtime SDK demo browser acceptance",
        {
          lane: "interaction",
          run: "bun scripts/run-browser-e2e.ts ./test/e2e/realtime-demo.browser.e2e.ts",
        },
      ],
      [
        "Session pin browser acceptance",
        {
          lane: "knowledge",
          run: "bun test --max-concurrency=1 --timeout 180000 ./test/e2e/session-pins.browser.e2e.ts",
        },
      ],
      [
        "Responsive knowledge surfaces browser acceptance",
        {
          lane: "knowledge",
          run: "bun test --max-concurrency=1 --timeout 300000 ./test/e2e/knowledge-surfaces.browser.e2e.ts",
        },
      ],
      [
        "Organization onboarding lifecycle acceptance",
        {
          lane: "onboarding",
          run: "bun scripts/run-browser-e2e.ts ./test/e2e/organization-onboarding-acceptance.e2e.ts",
        },
      ],
      [
        "Workbench browser acceptance",
        {
          lane: "workbench",
          run: "bun test --max-concurrency=1 --timeout 180000 ./test/e2e/workbench.browser.e2e.ts",
        },
      ],
    ]);
    const hasCompleteBrowserLaneContract = (candidate: any) =>
      candidate.name === "Browser and visual acceptance (${{ matrix.lane }})" &&
      candidate.strategy?.["fail-fast"] === false &&
      candidate.strategy?.matrix?.include ===
        "${{ fromJSON(needs.plan.outputs.browser_lane_matrix) }}" &&
      [...expectedBrowserGates].every(([stepName, expected]) => {
        const step = candidate.steps.find((entry: any) => entry.name === stepName);
        return (
          step?.if === `\${{ matrix.lane == '${expected.lane}' }}` && step.run === expected.run
        );
      });
    expect(hasCompleteBrowserLaneContract(browser)).toBe(true);
    const missingWorkbenchLane = structuredClone(browser);
    missingWorkbenchLane.strategy.matrix.include = "${{ fromJSON(needs.plan.outputs.other) }}";
    expect(hasCompleteBrowserLaneContract(missingWorkbenchLane)).toBe(false);
    const misroutedWorkbenchGate = structuredClone(browser);
    misroutedWorkbenchGate.steps.find(
      (step: any) => step.name === "Workbench browser acceptance",
    ).if = "${{ matrix.lane == 'knowledge' }}";
    expect(hasCompleteBrowserLaneContract(misroutedWorkbenchGate)).toBe(false);

    // Browser runtimes install through the shared composite action so the
    // download is cached and every attempt is bounded by a hard wall clock. An
    // unbounded install can wedge for the 360-minute job default while holding
    // a runner, which starves every other pull request in the account.
    const browserInstalls = browser.steps.filter((step: any) =>
      String(step.uses ?? "").includes("playwright-browsers"),
    );
    expect(browserInstalls).toEqual([
      {
        name: "Install pinned lane browser runtimes",
        uses: "./.github/actions/playwright-browsers",
        "timeout-minutes": 17,
        with: {
          browsers:
            "${{ matrix.lane == 'workbench' && 'chromium firefox webkit' || matrix.lane == 'accounts' && matrix.engine || 'chromium' }}",
        },
      },
    ]);
    expect(
      browser.steps.filter((step: any) => String(step.run ?? "").includes("playwright install")),
    ).toEqual([]);
    for (const stepName of [
      "Editable artifact browser acceptance",
      "Install pinned artifact native toolchain",
      "Editable artifact full-stack browser acceptance",
    ]) {
      expect(browser.steps.find((step: any) => step.name === stepName).if).toBe(
        "${{ matrix.lane == 'workbench' }}",
      );
    }
    expect(
      browser.steps.find((step: any) => step.name === "Upload editable artifact visual evidence")
        .if,
    ).toBe(
      "${{ always() && matrix.lane == 'workbench' && (steps.editable_artifact_browser.outcome == 'success' || steps.editable_artifact_browser.outcome == 'failure') }}",
    );
    // Supersedes the former "browser lanes never cache ms-playwright" lock.
    // The browser cache now lives one level down in the shared composite
    // action, so assert it there rather than asserting its absence here - an
    // absence check against this job would silently guard nothing.
    expect(
      browser.steps.some(
        (step: any) =>
          String(step.uses ?? "").startsWith("actions/cache@") &&
          JSON.stringify(step.with ?? {}).includes("ms-playwright"),
      ),
    ).toBe(false);
    const browserAction = readFileSync(
      join(root, ".github/actions/playwright-browsers/action.yml"),
      "utf8",
    );
    expect(browserAction).toContain("path: ~/.cache/ms-playwright");
    expect(
      browser.steps.find((step: any) => step.name === "Browser account session-set acceptance").env,
    ).toEqual({
      OPENGENI_REQUIRE_REAL_DB: "1",
      OPENGENI_ACCOUNT_BROWSER_ENGINE: "${{ matrix.engine }}",
      OPENGENI_ACCOUNT_EVIDENCE_DIR: "/tmp/opengeni-account-acceptance",
    });
    expect(
      browser.steps.find(
        (step: any) => step.name === "Codex quota and entitlement browser acceptance",
      ).env,
    ).toEqual({
      OPENGENI_REQUIRE_REAL_DB: "1",
      OPENGENI_CODEX_QUOTA_EVIDENCE_DIR: "/tmp/codex-quota-evidence",
    });
    for (const stepName of [
      "Session pin browser acceptance",
      "Responsive knowledge surfaces browser acceptance",
    ])
      expect(browser.steps.find((step: any) => step.name === stepName).env).toEqual({
        OPENGENI_REQUIRE_REAL_DB: "1",
      });
    expect(
      browser.steps.find(
        (step: any) => step.name === "Organization onboarding lifecycle acceptance",
      ).env,
    ).toEqual({
      OPENGENI_REQUIRE_REAL_DB: "1",
      OPENGENI_ONBOARDING_EVIDENCE_DIR: "/tmp/opengeni-onboarding-evidence",
    });

    const expectedEvidence = {
      "Upload browser account acceptance evidence": {
        if: "${{ always() && matrix.lane == 'accounts' && (steps.browser_accounts.outcome == 'success' || steps.browser_accounts.outcome == 'failure') }}",
        name: "browser-account-acceptance-${{ matrix.engine }}",
        path: ["/tmp/opengeni-account-acceptance"],
      },
      "Upload session pin visual evidence": {
        if: "${{ always() && matrix.lane == 'knowledge' && (steps.session_pin_browser.outcome == 'success' || steps.session_pin_browser.outcome == 'failure') }}",
        name: "sessionpin-session-pin-visual-evidence",
        path: [
          "/tmp/sessionpin-session-pin-desktop-light.png",
          "/tmp/sessionpin-session-pin-desktop-dark.png",
          "/tmp/sessionpin-session-pin-mobile-light.png",
          "/tmp/sessionpin-session-pin-mobile-dark.png",
          "/tmp/sessionpin-session-pin-mobile-375-light.png",
          "/tmp/sessionpin-session-pin-mobile-375-dark.png",
        ],
      },
      "Upload Codex quota visual evidence": {
        if: "${{ always() && matrix.lane == 'interaction' }}",
        name: "codex-quota-codex-quota-entitlement-visual-evidence",
        path: [
          "/tmp/codex-quota-evidence/codex-quota-desktop-light.png",
          "/tmp/codex-quota-evidence/codex-quota-desktop-dark.png",
          "/tmp/codex-quota-evidence/codex-quota-mobile-light.png",
          "/tmp/codex-quota-evidence/codex-quota-mobile-dark.png",
        ],
      },
      "Upload responsive knowledge-surface evidence": {
        if: "${{ always() && matrix.lane == 'knowledge' && (steps.knowledge_surfaces_browser.outcome == 'success' || steps.knowledge_surfaces_browser.outcome == 'failure') }}",
        name: "responsive-knowledge-surface-evidence",
        path: [
          "/tmp/knowledge-surfaces-320-light-memory.png",
          "/tmp/knowledge-surfaces-320-dark-memory.png",
          "/tmp/knowledge-surfaces-375-light-variable-sets.png",
          "/tmp/knowledge-surfaces-375-dark-variable-sets.png",
          "/tmp/knowledge-surfaces-768-light-documents.png",
          "/tmp/knowledge-surfaces-768-dark-documents.png",
          "/tmp/knowledge-surfaces-desktop-light-memory.png",
          "/tmp/knowledge-surfaces-desktop-dark-memory.png",
          "/tmp/agent-knowledge-320-light-overview.png",
          "/tmp/agent-knowledge-375-dark-overview.png",
          "/tmp/agent-knowledge-768-light-overview.png",
          "/tmp/agent-knowledge-desktop-dark-overview.png",
        ],
      },
      "Upload workbench visual evidence": {
        if: "${{ always() && matrix.lane == 'workbench' && (steps.workbench_browser.outcome == 'success' || steps.workbench_browser.outcome == 'failure') }}",
        name: "workbench-visual-evidence",
        path: [
          "/tmp/workbench-mobile-dark-dense.png",
          "/tmp/workbench-tablet-light-offline.png",
          "/tmp/workbench-desktop-dark-changes.png",
          "/tmp/workbench-desktop-light-files.png",
        ],
      },
      "Upload organization onboarding evidence": {
        if: "${{ always() && matrix.lane == 'onboarding' && (steps.organization_onboarding.outcome == 'success' || steps.organization_onboarding.outcome == 'failure') }}",
        name: "organization-onboarding-acceptance-evidence",
        path: [
          "/tmp/opengeni-onboarding-evidence/organization-onboarding-evidence.json",
          "/tmp/opengeni-onboarding-evidence/onboarding-owner-desktop-1440.png",
          "/tmp/opengeni-onboarding-evidence/onboarding-setup-mobile-390.png",
          "/tmp/opengeni-onboarding-evidence/onboarding-registered-mobile-320.png",
          "/tmp/opengeni-onboarding-evidence/contrast-failure.json",
          "/tmp/opengeni-onboarding-evidence/contrast-failure.png",
        ],
      },
    } as const;
    for (const [stepName, expected] of Object.entries(expectedEvidence)) {
      const upload = browser.steps.find((step: any) => step.name === stepName);
      expect(upload.uses).toBe("actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9");
      expect(upload.if).toBe(expected.if);
      expect(upload.with.name).toBe(expected.name);
      expect(upload.with["if-no-files-found"]).toBe("error");
      expect(upload.with["retention-days"]).toBe(14);
      expect(upload.with.path.trim().split("\n")).toEqual(expected.path);
    }

    const aggregate = ci.jobs.test;
    expect(aggregate.name).toBe("Typecheck and unit tests");
    expect(aggregate.needs).toEqual([
      "plan",
      "source-contracts",
      "unit-shards",
      "integration-shards",
      "integration-shards-postgres-orchestrator",
      "e2e-shards",
      "test-suite",
      "sandbox-acceptance",
      "browser-acceptance",
      "browserd-real-e2e",
      "package-contracts",
      "deployment",
      "artifact-runtime",
      "orchestrator-fault-injection",
      "images",
      // Only to skip an intermediate batch member (docs/merge-batcher.md).
      "batch-receipt",
    ]);
    expect(aggregate.if).toBe(
      "${{ always() && !(needs.batch-receipt.result == 'success' && needs.batch-receipt.outputs.kind == 'intermediate') && !(github.event_name == 'pull_request' && github.head_ref == 'main' && github.base_ref == 'production') }}",
    );
    expect(aggregate.permissions ?? ci.permissions).toEqual({
      contents: "read",
    });
    expect(aggregate.steps.some((step: any) => step.env?.GITHUB_TOKEN)).toBe(false);
    expect(
      aggregate.steps.find(
        (step: any) =>
          step.name === "Require successful impact planning before candidate execution",
      ).run,
    ).toBe('test "$PLAN_RESULT" = "success"');
    const requireLanes = aggregate.steps.find(
      (step: any) => step.name === "Require every split CI lane",
    );
    expect(requireLanes.env).toEqual({
      RESULTS: "${{ toJSON(needs) }}",
      EVENT_NAME: "${{ github.event_name }}",
      MODE: "${{ needs.plan.outputs.mode }}",
      UNIT_COUNT: "${{ needs.plan.outputs.unit_count }}",
      INTEGRATION_COUNT: "${{ needs.plan.outputs.integration_count }}",
      E2E_COUNT: "${{ needs.plan.outputs.e2e_count }}",
      BROWSER_LANE_COUNT: "${{ needs.plan.outputs.browser_lane_count }}",
      BROWSERD_REAL_E2E: "${{ needs.plan.outputs.browserd_real_e2e }}",
      ARTIFACT_RUNTIME_REQUIRED: "${{ needs.plan.outputs.artifact_runtime_required }}",
      FAULT_INJECTION_REQUIRED: "${{ needs.plan.outputs.fault_injection }}",
      BAKE_IMAGES: "${{ needs.plan.outputs.bake_images }}",
      BUILD_COUNT: "${{ needs.plan.outputs.build_count }}",
      // Boolean JSON for jq; only a bound exact-tree batch receipt is true.
      ATTESTED: "${{ needs.plan.outputs.attested == 'true' }}",
    });
    expect(requireLanes.run).toContain("scripts/ci/required-results.jq");
    expect(requireLanes.run).toContain('--argjson attested "$ATTESTED"');
    expect(ci.jobs["automation-report"].needs).toEqual([
      "automation-admission",
      "test",
      "deployment",
      "images",
    ]);
  });

  test("keeps release-head retention base-owned, explicit, and narrowly authorized", () => {
    expect(seal.on.workflow_dispatch.inputs).toEqual({
      pull_request_number: expect.objectContaining({ required: true }),
      reviewed_base_sha: expect.objectContaining({ required: true }),
      reviewed_head_sha: expect.objectContaining({ required: true }),
      merged_source_sha: expect.objectContaining({
        required: false,
        default: "",
      }),
    });
    expect(seal.permissions).toEqual({ contents: "read" });
    expect(seal.jobs.seal.permissions).toEqual({
      checks: "write",
      contents: "write",
      "pull-requests": "read",
    });
    expect(seal.jobs.seal.if).toBe("${{ github.ref == 'refs/heads/main' }}");
    expect(sealText).toContain("seal-release-head");
    expect(sealText).toContain("recover-release-head");
    expect(sealText).not.toContain("pull_request_target");
    expect(sealText).not.toContain("pull-requests: write");
    expect(seal.jobs.seal.steps[0].uses).toBe(
      "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    );
    expect(seal.jobs.seal.steps[0].with).toEqual(
      expect.objectContaining({
        ref: "${{ github.sha }}",
        "persist-credentials": false,
      }),
    );
  });

  test("retains only exact current main as post-source workflow authority", () => {
    expect(retainController.on.workflow_dispatch.inputs).toEqual({
      controller_sha: expect.objectContaining({ required: true }),
    });
    expect(retainController.permissions).toEqual({ contents: "read" });
    expect(retainController.jobs.retain.permissions).toEqual({ contents: "write" });
    expect(retainController.jobs.retain.if).toBe("${{ github.ref == 'refs/heads/main' }}");
    expect(retainControllerText).toContain("retain-release-controller");
    expect(retainControllerText).not.toContain("pull_request_target");
    expect(retainControllerText).not.toContain("pull-requests: write");
  });

  test("binds explicit source-admission and aggregate reports to the exact head", () => {
    expect(ciText).toContain("begin-version-checks");
    expect(ciText).toContain("admit-version-ci");
    expect(ciText).toContain("complete-version-check");
    expect(ciText).toContain("AUTOMATION_CHECK_KIND: source-admission");
    expect(ciText).toContain("AUTOMATION_CHECK_KIND: automation-ci");
    expect(releaseAutomationText).toContain("releaseHeadTagPrefix");
    expect(releaseSourceAdmissionText).toContain("verify-approved-merge");
  });

  test("keeps moving-main tree normalization out of the base-owned hotfix helper", () => {
    expect(releaseAutomationText).toContain("function canonicalReleaseLeafMap");
    expect(sourceAdmissionHelperText).not.toContain("export function canonicalLeafMap");
  });

  test("runs final publication behind the historical retained-controller gate", () => {
    expect(release.on.workflow_dispatch.inputs.controller_sha).toEqual(
      expect.objectContaining({ required: true }),
    );
    expect(release.jobs.admission).toEqual(
      expect.objectContaining({
        uses: "./.github/workflows/release-publication-admission.yml",
        with: {
          source_sha: "${{ inputs.source_sha }}",
          controller_sha: "${{ inputs.controller_sha }}",
          candidate_run_id: "${{ inputs.candidate_run_id }}",
          acceptance_run_id: "${{ inputs.acceptance_run_id }}",
        },
        permissions: { actions: "read", contents: "read" },
      }),
    );
    expect(release.jobs.publish.needs).toBe("admission");
    expect(releasePublicationAdmissionText).toContain("ref: ${{ github.sha }}");
    expect(releasePublicationAdmissionText).toContain(
      'git -C .release/source merge-base --is-ancestor "$SOURCE_SHA" origin/production',
    );
    expect(releasePublicationAdmissionText).toContain("--kind candidate");
    expect(releasePublicationAdmissionText).toContain("--kind acceptance");
    expect(releasePublicationAdmissionText).toContain('--controller-sha "$CONTROLLER_SHA"');
    expect(releasePublicationAdmissionText).not.toContain("verify-approved-merge");
    expect(releaseText).toContain("uses: ./.release/controller/.github/actions/public-oci-login");
  });

  test("writes approved provenance outputs from the provider result field names", () => {
    expect(releaseAutomationText).toContain("approved_pr_number: result.pullRequestNumber");
    expect(releaseAutomationText).toContain("approved_pr_head_sha: result.reviewedHeadSha");
    expect(releaseAutomationText).toContain("approved_review_id: result.review.id");
  });

  test("requires complete live acceptance before any publication", () => {
    expect(releaseText).not.toContain("maintainer_fast_path");
    expect(releaseText).not.toContain("maintainer-fast-path");
    expect(releaseText).toContain("Download and validate the complete acceptance bundle");
    expect(releaseText).toContain("bun scripts/verify-workbench-acceptance-bundle.ts");
    expect(releaseText).toContain("confirm_zero_gaps must be explicitly true");
    expect(releaseText).toContain("bun run typecheck");
    expect(releaseText).toContain("bun run build:packages");
    expect(releaseText).toContain("bun scripts/publish-closure-guard.ts");
  });

  test("hashes immutable GitHub artifact downloads before extraction", () => {
    expect(releaseText).toContain("/actions/artifacts/${artifact_id}/zip");
    expect(releaseText).toContain("sha256sum --check --strict");
    expect(releaseText).toContain('unzip -q "$zip"');
  });
});
