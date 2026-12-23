import { describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as realDb from "@opengeni/db";
import { resolveTurnExecutionPolicyV1 } from "@opengeni/config";
import type { GitCredentialsRequest, ResourceRef } from "@opengeni/contracts";
import { PersonalGitHubUnavailableError } from "@opengeni/core/git-credentials";
import { createObservability } from "@opengeni/observability";
import { gitCredentialBindingHash, gitSessionKey } from "@opengeni/runtime";
import { testSettings } from "@opengeni/testing/settings";
import { hostShellSession } from "../../../packages/runtime/test/isolated-git-home-fixture";
import {
  prepareRunCredentials,
  type PrepareRunCredentialsDeps,
} from "../src/activities/agent-turn/run-credentials";
import { createTurnContext } from "../src/activities/agent-turn/turn-context";
import { buildPersonalGitHubGitCredentials } from "../src/personal-github-git-credentials";

// Regression: a managed-sandbox turn started by a message from a chat of
// another person carries no Your GitHub delegation for this chat's repository.
// The mint threw, and the turn's first tool call ended the whole turn.

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const WORKSPACE = "22222222-2222-4222-8222-2222222222c3";
const SESSION = "44444444-4444-4444-8444-4444444444c3";
const TURN = "44444444-4444-4444-8444-444444447777";
const ATTEMPT = "44444444-4444-4444-8444-444444448888";
const PERSONAL_BINDING = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaac3";
const PERSONAL_URI = "https://github.com/octocat/private";
const ROUTE = `https://api.example.test/v1/git/personal/${"a".repeat(43)}`;

const personalRepo: Extract<ResourceRef, { kind: "repository" }> = {
  kind: "repository",
  uri: PERSONAL_URI,
  ref: "main",
  provider: "github",
  connectionType: "github_personal",
  credentialBindingId: PERSONAL_BINDING,
  repositoryId: "101",
  access: "write",
};
const otherRepo: Extract<ResourceRef, { kind: "repository" }> = {
  kind: "repository",
  uri: "https://gitlab.com/acme/app.git",
  ref: "main",
  provider: "gitlab",
  credentialBindingId: "gitlab/app",
};

const turnRow = {
  id: TURN,
  executionGeneration: 1,
  personalConnectionDelegations: [],
  mcpAccountBindings: [],
  initiator: { kind: "subject", subjectId: "user:other", label: "Other" },
  initiatorContext: {},
};

// mock.module is process-wide: only this file's session gets the fixtures.
let attached: ResourceRef[] = [];
let attemptIsCurrent = true;
const realResources = realDb.getSessionResourcesForAuthority;
const realTurn = realDb.getSessionTurnForAttempt;
const realProjection = realDb.getSessionAuthorityProjection;
const realProvider = realDb.resolveWorkspaceCredentialProvider;
mock.module("@opengeni/db", () => ({
  ...realDb,
  resolveWorkspaceCredentialProvider: async (...args: Parameters<typeof realProvider>) =>
    args[1].workspaceId === WORKSPACE ? null : await realProvider(...args),
  getSessionResourcesForAuthority: async (...args: Parameters<typeof realResources>) =>
    args[2] === SESSION ? attached : await realResources(...args),
  getSessionTurnForAttempt: async (...args: Parameters<typeof realTurn>) =>
    args[2] === SESSION ? (attemptIsCurrent ? turnRow : null) : await realTurn(...args),
  getSessionAuthorityProjection: async (...args: Parameters<typeof realProjection>) =>
    args[2] === SESSION ? { rootSessionId: SESSION } : await realProjection(...args),
}));

const settings = testSettings({
  sandboxBackend: "modal",
  publicBaseUrl: "https://api.example.test",
  webBaseUrl: "https://app.example.test",
  githubPersonalOauthEnabled: true,
  integrationsStateSecret: "broker-secret",
});
const policy = resolveTurnExecutionPolicyV1(settings, {
  modelId: settings.openaiModel,
  requestedModelId: null,
  modelSource: "session",
  reasoningEffort: "low",
  reasoningSource: "session",
});

async function prepare(
  options: {
    resources?: ResourceRef[];
    establishPolicy?: "on-demand" | "eager";
    personal?: PrepareRunCredentialsDeps["personalGitHubCredentials"];
  } = {},
) {
  attemptIsCurrent = true;
  attached = options.resources ?? [personalRepo, otherRepo];
  const context = createTurnContext({ settings, cancellationRequestedAt: null });
  context.attempt.turnId = TURN;
  context.attempt.executionGeneration = 1;
  const prepared = await prepareRunCredentials({
    ...context,
    input: {
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: SESSION,
      turnId: TURN,
      attemptId: ATTEMPT,
      workflowId: "fixture-workflow",
      workflowRunId: "fixture-workflow-run",
      trigger: { kind: "next" },
    },
    settings,
    db: {},
    observability: createObservability(settings, { component: "worker" }),
    connectionCredentials: {
      gitCredentials: async (request: GitCredentialsRequest) => ({
        token: "app-token",
        workspaceId: request.workspaceId,
        credentialBindingId: request.credentialBindingId,
        provider: request.provider,
        providerHost: request.providerHost,
      }),
    },
    personalGitHubCredentials:
      options.personal ?? buildPersonalGitHubGitCredentials({} as never, settings),
    turn: { ...turnRow, resources: attached },
    session: { id: SESSION, rootSessionId: SESSION, mcpServers: [], metadata: {} },
    turnExecutionPolicy: policy,
    fileAuthoritySubjectId: null,
    runSettings: settings,
    workspaceVariableSet: null,
    turnResources: attached,
    turnTools: [],
    requiredGeneratedVideoFiles: [],
    machinePrimary: false,
    activeSandboxBackend: "modal",
    groupBoxBackend: "modal",
    sandboxCreationBackend: "none",
    effectiveRunCredentialBackend: "modal",
    establishPolicy: options.establishPolicy ?? "on-demand",
    connectionScope: { accountId: ACCOUNT, workspaceId: WORKSPACE },
    runWorkspaceMutationForSandbox: async (
      _sandbox: unknown,
      _operation: unknown,
      mutation: () => Promise<unknown>,
    ) => await mutation(),
  } as unknown as PrepareRunCredentialsDeps);
  return {
    prepared,
    context,
    close: async () => {
      await Promise.all(context.renewals.gitCredentialRenewals.map((loop) => loop.stop()));
      await context.renewals.codemodeTokenRenewal?.stop();
      prepared.runMcpCredentials.close();
    },
  };
}

/** The person's broker, with access that can come and go during a turn. */
function personalBroker() {
  const state = { error: null as string | null, pass: "person-pass" };
  const credentials = async (request: GitCredentialsRequest) => {
    if (state.error) throw new PersonalGitHubUnavailableError(state.error);
    return {
      token: state.pass,
      expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      workspaceId: request.workspaceId,
      credentialBindingId: request.credentialBindingId,
      provider: "github" as const,
      providerHost: "github.com",
      transport: {
        kind: "http_broker" as const,
        repositories: request.repositoryRefs!.map((ref, index) => ({
          repositoryUri: ref.uri,
          brokerUri: index === 0 ? ROUTE : ROUTE.replace(/a/gu, "b"),
        })),
      },
    };
  };
  return { state, credentials };
}

function expectOnlyPersonalUnavailable(
  bindings:
    | ReadonlyArray<{
        credentialBindingId: string;
        token: string;
        unavailable?: string;
        identity?: unknown;
        transport?: { repositories: ReadonlyArray<{ repositoryUri: string; brokerUri: string }> };
      }>
    | undefined,
) {
  expect(bindings).toHaveLength(2);
  const personal = bindings!.find((entry) => entry.credentialBindingId === PERSONAL_BINDING)!;
  expect(personal.token).toBe("");
  expect(personal.identity).toBeUndefined();
  expect(personal.unavailable).toContain("this chat was not given the person’s Your GitHub access");
  expect(personal.unavailable).toContain("does not fall back to another GitHub identity");
  expect(personal.transport!.repositories).toEqual([
    {
      repositoryUri: PERSONAL_URI,
      brokerUri: expect.stringMatching(
        /^https:\/\/api\.example\.test\/v1\/git\/personal\/opengeni-your-github-unavailable[\w-]{11}$/u,
      ),
    },
  ]);
  const other = bindings!.find((entry) => entry.credentialBindingId === "gitlab/app")!;
  expect(other.token).toBe("app-token");
  expect(other.unavailable).toBeUndefined();
}

describe("a managed-sandbox turn without the person's GitHub access", () => {
  test("keeps running when the sandbox starts lazily: only that binding has no credential", async () => {
    const { prepared, close } = await prepare();
    try {
      const minted = await prepared.startRunGitCredentialsMint();
      expectOnlyPersonalUnavailable(minted?.bindings);
      expect(minted?.gitTokens).toEqual({ gitlab: "app-token" });
    } finally {
      await close();
    }
  });

  test("keeps running when the sandbox is prepared at turn start", async () => {
    const { prepared, close } = await prepare({ establishPolicy: "eager" });
    try {
      expectOnlyPersonalUnavailable(prepared.initialGitCredentials?.bindings);
    } finally {
      await close();
    }
  });

  test("a lost attempt is still an error", async () => {
    const { prepared, close } = await prepare();
    try {
      attemptIsCurrent = false;
      await expect(prepared.startRunGitCredentialsMint()).rejects.toThrow(
        "credential authority is no longer current",
      );
    } finally {
      await close();
    }
  });

  test("access lost during the turn removes the pass, and access regained restores it", async () => {
    const broker = personalBroker();
    const root = mkdtempSync(join(tmpdir(), "opengeni-managed-git-renewal-"));
    const home = join(root, "home");
    const onHost = (path: string) => path.replace(/^\/workspace\//u, `${root}/workspace/`);
    const { prepared, context, close } = await prepare({ personal: broker.credentials });
    try {
      const session = {
        ...hostShellSession(home, {
          rewriteCommand: (cmd) => cmd.replaceAll("'/workspace/", `'${root}/workspace/`),
        }),
        createEditor: () => ({
          createFile: async ({ path, diff }: { path: string; diff: string }) => {
            mkdirSync(dirname(onHost(path)), { recursive: true });
            writeFileSync(onHost(path), diff.replace(/^\+/gmu, ""), { mode: 0o600 });
          },
          updateFile: async () => undefined,
          deleteFile: async ({ path }: { path: string }) => rmSync(onHost(path), { force: true }),
        }),
      };
      const directory = join(home, ".opengeni/git-credentials/sessions", gitSessionKey(SESSION));
      const hash = gitCredentialBindingHash(PERSONAL_BINDING);
      const files = () =>
        readdirSync(directory)
          .filter((name) => name.startsWith(hash))
          .map((name) => [
            name.slice(hash.length + 1),
            readFileSync(join(directory, name), "utf8"),
          ]);
      const minted = await prepared.startRunGitCredentialsMint();
      await prepared.attachGitCredentialRenewal(session as never, minted, {} as never);
      const renew = async () =>
        await Promise.all(
          context.renewals.gitCredentialRenewals.map(async (loop) => await loop.refreshNow()),
        );

      broker.state.pass = "person-pass-2";
      await renew();
      expect(files()).toEqual([["token", "person-pass-2"]]);

      broker.state.error = "personal GitHub Git connection is unavailable";
      await renew();
      await renew();
      expect(files()).toEqual([
        ["token-missing", expect.stringContaining("connection needs to be reconnected")],
      ]);

      broker.state.error = null;
      broker.state.pass = "person-pass-3";
      await renew();
      // The reason file may stay: it is read only without a pass.
      expect(files()).toContainEqual(["token", "person-pass-3"]);
    } finally {
      await close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("nothing renews an unavailable binding; the others renew", async () => {
    const { prepared, context, close } = await prepare();
    try {
      const minted = await prepared.startRunGitCredentialsMint();
      await prepared.attachGitCredentialRenewal({} as never, minted, {} as never);
      expect(context.renewals.gitCredentialRenewals).toHaveLength(1);
    } finally {
      await close();
    }
  });

  test("attaching a repository mid-turn: one without access changes nothing, another one works", async () => {
    const { prepared, close } = await prepare({ resources: [otherRepo] });
    try {
      const before = await prepared.startRunGitCredentialsMint();
      attached = [otherRepo, personalRepo];
      expect(await prepared.mintGitCredentialsForAttachedRepository(personalRepo)).toBeUndefined();
      expect(await prepared.startRunGitCredentialsMint()).toBe(before!);
    } finally {
      await close();
    }
    const second = await prepare({ resources: [personalRepo] });
    try {
      attached = [personalRepo, otherRepo];
      const minted = await second.prepared.mintGitCredentialsForAttachedRepository(otherRepo);
      expectOnlyPersonalUnavailable(minted?.bindings);
    } finally {
      await second.close();
    }
  });
});
