import { afterEach, describe, expect, mock, test } from "bun:test";
import * as realDb from "@opengeni/db";
import { resolveTurnExecutionPolicyV1 } from "@opengeni/config";
import { createObservability } from "@opengeni/observability";
import { materializeRunCredentials, normalizeRunCredentialsResolution } from "@opengeni/runtime";
import { testSettings } from "@opengeni/testing/settings";
import {
  closeLiveBoxes,
  makeBox,
  type LiveLocalSession,
} from "../../../packages/runtime/test/run-credentials-fixture";
import {
  prepareRunCredentials,
  type PrepareRunCredentialsDeps,
} from "../src/activities/agent-turn/run-credentials";
import { createTurnContext } from "../src/activities/agent-turn/turn-context";

// A turn whose credential cleanup never ran (the worker was lost, or the
// sandbox did not answer) leaves its files in the chat's sandbox. The chat's
// next turn may have no credentials of its own and belong to someone else.

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const WORKSPACE = "22222222-2222-4222-8222-2222222222d4";
const TURN = "44444444-4444-4444-8444-44444444d777";
const EARLIER_ATTEMPT = "44444444-4444-4444-8444-44444444d111";
const ATTEMPT = "44444444-4444-4444-8444-44444444d888";
const SECRET = "earlier-turn-secret";

const realTurn = realDb.getSessionTurnForAttempt;
const realProjection = realDb.getSessionAuthorityProjection;
const realProvider = realDb.resolveWorkspaceCredentialProvider;
const turnRow = {
  id: TURN,
  executionGeneration: 1,
  personalConnectionDelegations: [],
  mcpAccountBindings: [],
  initiator: { kind: "subject", subjectId: "user:first", label: "First" },
  initiatorContext: {},
};
// mock.module is process-wide: only this file's workspace gets the fixtures.
mock.module("@opengeni/db", () => ({
  ...realDb,
  resolveWorkspaceCredentialProvider: async (...args: Parameters<typeof realProvider>) =>
    args[1].workspaceId === WORKSPACE ? null : await realProvider(...args),
  getSessionTurnForAttempt: async (...args: Parameters<typeof realTurn>) =>
    args[1] === WORKSPACE ? turnRow : await realTurn(...args),
  getSessionAuthorityProjection: async (...args: Parameters<typeof realProjection>) =>
    args[1] === WORKSPACE ? { rootSessionId: args[2] } : await realProjection(...args),
}));

const settings = testSettings({ sandboxBackend: "modal" });
const policy = resolveTurnExecutionPolicyV1(settings, {
  modelId: settings.openaiModel,
  requestedModelId: null,
  modelSource: "session",
  reasoningEffort: "low",
  reasoningSource: "session",
});

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  await closeLiveBoxes();
});

/** The next turn of the chat, with no credential source of its own. */
async function nextTurnWithoutCredentials(sessionId: string, subjectId: string) {
  const context = createTurnContext({ settings, cancellationRequestedAt: null });
  context.attempt.turnId = TURN;
  context.attempt.executionGeneration = 1;
  const turn = {
    ...turnRow,
    initiator: { kind: "subject", subjectId, label: "Person" },
    initiatingHumanSubjectId: subjectId,
    resources: [],
  };
  const prepared = await prepareRunCredentials({
    ...context,
    input: {
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId,
      turnId: TURN,
      attemptId: ATTEMPT,
      workflowId: "fixture-workflow",
      workflowRunId: "fixture-workflow-run",
      trigger: { kind: "next" },
    },
    settings,
    db: {},
    observability: createObservability(settings, { component: "worker" }),
    turn,
    session: { id: sessionId, rootSessionId: sessionId, mcpServers: [], metadata: {} },
    turnExecutionPolicy: policy,
    fileAuthoritySubjectId: null,
    personWhoLeft: async () => null,
    runSettings: settings,
    workspaceVariableSet: null,
    turnResources: [],
    turnTools: [],
    requiredGeneratedVideoFiles: [],
    machinePrimary: false,
    activeSandboxBackend: "modal",
    groupBoxBackend: "modal",
    sandboxCreationBackend: "none",
    effectiveRunCredentialBackend: "modal",
    establishPolicy: "on-demand",
    connectionScope: { accountId: ACCOUNT, workspaceId: WORKSPACE },
    runWorkspaceMutationForSandbox: async (
      _sandbox: unknown,
      _operation: unknown,
      mutation: () => Promise<unknown>,
    ) => await mutation(),
  } as unknown as PrepareRunCredentialsDeps);
  closers.push(async () => {
    await Promise.all(context.renewals.gitCredentialRenewals.map((loop) => loop.stop()));
    await context.renewals.codemodeTokenRenewal?.stop();
    prepared.runMcpCredentials.close();
  });
  return prepared;
}

const sandboxOf = (box: LiveLocalSession) =>
  ({
    established: { session: box, instanceId: "box-1", backendId: "modal" },
    leaseEpoch: 1,
  }) as never;

const root = (sessionId: string) => `/tmp/opengeni-run-credentials/${sessionId}`;

async function leaveFilesOfEarlierTurn(box: LiveLocalSession, sessionId: string) {
  await materializeRunCredentials(
    box as never,
    normalizeRunCredentialsResolution(
      {
        status: "ok",
        accountId: ACCOUNT,
        workspaceId: WORKSPACE,
        sessionId,
        environment: { AWS_SECRET_ACCESS_KEY: SECRET },
        files: [{ path: "aws/token", content: SECRET, mode: "0400" }],
        fileEnvironment: { AWS_WEB_IDENTITY_TOKEN_FILE: "aws/token" },
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      { accountId: ACCOUNT, workspaceId: WORKSPACE, sessionId },
    ),
    { sessionId, attemptId: EARLIER_ATTEMPT, executionGeneration: 1 },
  );
}

/** What any program in the box finds by looking through the chat's folder. */
async function readableSecrets(box: LiveLocalSession, sessionId: string) {
  const found = await box.exec({
    cmd: `grep -rl -- ${SECRET} ${root(sessionId)} 2>/dev/null || true`,
  });
  return found.stdout.split("\n").filter(Boolean);
}

describe("files an earlier turn left in the chat's sandbox", () => {
  for (const [who, subjectId] of [
    ["the same person", "user:first"],
    ["another person", "user:second"],
  ] as const) {
    test(`are gone before a turn of ${who} without credentials runs commands`, async () => {
      const sessionId = crypto.randomUUID();
      const box = await makeBox();
      await leaveFilesOfEarlierTurn(box, sessionId);
      expect((await readableSecrets(box, sessionId)).length).toBeGreaterThan(0);

      const prepared = await nextTurnWithoutCredentials(sessionId, subjectId);
      await prepared.attachRunCredentialRenewal(box as never, null, sandboxOf(box));

      expect(await readableSecrets(box, sessionId)).toEqual([]);
    });
  }
});
