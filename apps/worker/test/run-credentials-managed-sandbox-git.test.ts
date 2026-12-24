import { afterEach, describe, expect, mock, test } from "bun:test";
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
const SECOND_URI = "https://github.com/octocat/second";
const SECOND_ROUTE = `https://api.example.test/v1/git/personal/${"b".repeat(43)}`;
const secondRepo: Extract<ResourceRef, { kind: "repository" }> = {
  ...personalRepo,
  uri: SECOND_URI,
  repositoryId: "102",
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
let delegations: unknown[] = [];
let denial = "";
afterEach(() => {
  delegations = [];
  denial = "";
});
const personalDelegation = {
  serverId: "github:personal",
  connectionType: "github_personal",
  connectionId: "55555555-5555-4555-8555-5555555555c3",
  ownerSubjectId: "user:owner",
  originWorkspaceId: WORKSPACE,
  providerDomain: "github.com",
  kind: "oauth2",
  personalGitHubRepositorySelection: {
    credentialBindingId: PERSONAL_BINDING,
    connectionAuthorityGeneration: 1,
    selectionGeneration: 1,
    repositories: [
      {
        repositoryId: "101",
        fullName: "octocat/private",
        canonicalUrl: PERSONAL_URI,
        ref: "main",
        access: "write",
        selectionGeneration: 1,
      },
    ],
  },
};
const realResolveUse = realDb.resolveAcceptedConnectionUse;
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
    args[2] === SESSION
      ? attemptIsCurrent
        ? { ...turnRow, personalConnectionDelegations: delegations }
        : null
      : await realTurn(...args),
  resolveAcceptedConnectionUse: async (...args: Parameters<typeof realResolveUse>) =>
    args[1].sessionId === SESSION
      ? { status: "denied", reason: denial }
      : await realResolveUse(...args),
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
    personWhoLeft: async () => null,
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
  const state = {
    error: null as string | null,
    /** Repositories the person's access doesn't cover. */
    refused: [] as string[],
    pass: "person-pass",
  };
  const credentials = async (request: GitCredentialsRequest) => {
    if (state.error) throw new PersonalGitHubUnavailableError(state.error);
    const refusedNow = request
      .repositoryRefs!.map((ref) => ref.uri)
      .filter((uri) => state.refused.includes(uri));
    if (refusedNow.length > 0) {
      throw new PersonalGitHubUnavailableError(
        "personal GitHub repository authority changed",
        refusedNow,
      );
    }
    return {
      token: state.pass,
      expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      workspaceId: request.workspaceId,
      credentialBindingId: request.credentialBindingId,
      provider: "github" as const,
      providerHost: "github.com",
      transport: {
        kind: "http_broker" as const,
        repositories: request.repositoryRefs!.map((ref) => ({
          repositoryUri: ref.uri,
          brokerUri: ref.uri === PERSONAL_URI ? ROUTE : SECOND_ROUTE,
        })),
      },
    };
  };
  return { state, credentials };
}

/** A box on this host whose Git credential files can be read back. */
function renewalBox() {
  const root = mkdtempSync(join(tmpdir(), "opengeni-managed-git-renewal-"));
  const home = join(root, "home");
  const onHost = (path: string) => path.replace(/^\/workspace\//u, `${root}/workspace/`);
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
  return {
    session,
    files: () =>
      readdirSync(directory)
        .filter((name) => name.startsWith(hash))
        .map((name) => [name.slice(hash.length + 1), readFileSync(join(directory, name), "utf8")]),
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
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
    const { session, files, remove } = renewalBox();
    const { prepared, context, close } = await prepare({ personal: broker.credentials });
    try {
      const minted = await prepared.startRunGitCredentialsMint();
      let loseResponse = false;
      const exec = session.exec;
      session.exec = async (args) => {
        const result = await exec(args);
        if (loseResponse) throw new Error("the write's response was lost");
        return result;
      };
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

      // A pass whose write lands but reports an error gives way to the reason too.
      const gone = [
        ["token-missing", expect.stringContaining("connection needs to be reconnected")],
      ];
      broker.state.error = "personal GitHub Git connection is unavailable";
      await renew();
      expect(files()).toEqual(gone);
      broker.state.error = null;
      loseResponse = true;
      await renew();
      loseResponse = false;
      expect(files()).toContainEqual(["token", "person-pass-3"]);
      broker.state.error = "personal GitHub Git connection is unavailable";
      await renew();
      expect(files()).toEqual(gone);
    } finally {
      await close();
      remove();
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

  test("attaching another repository while the person's access is briefly gone works, and renewal restores access", async () => {
    const broker = personalBroker();
    const { prepared, context, close } = await prepare({
      resources: [personalRepo],
      personal: broker.credentials,
    });
    try {
      await prepared.startRunGitCredentialsMint();
      attached = [personalRepo, otherRepo];
      broker.state.error = "personal GitHub Git connection is unavailable";
      // Again too: the kept routes survive a second attach.
      for (let attach = 0; attach < 2; attach += 1) {
        const minted = await prepared.mintGitCredentialsForAttachedRepository(otherRepo);
        expect(minted?.bindings.map((binding) => binding.token)).toEqual(["", "app-token"]);
        const personal = minted!.bindings[0]!;
        expect(personal.unavailable).toContain("connection needs to be reconnected");
        expect(personal.transport!.repositories.map((route) => route.brokerUri)).toEqual([ROUTE]);
        await prepared.attachGitCredentialRenewal({} as never, minted, {} as never);
        expect(context.renewals.gitCredentialRenewals).toHaveLength(2);
      }

      broker.state.error = null;
      const minted = await prepared.mintGitCredentialsForAttachedRepository(otherRepo);
      expect(minted?.bindings.map((binding) => binding.token)).toEqual([
        "person-pass",
        "app-token",
      ]);
    } finally {
      await close();
    }
  });

  test("access to one of two repositories: that one works, the other is closed until the next turn", async () => {
    const broker = personalBroker();
    broker.state.refused = [SECOND_URI];
    const { session, files, remove } = renewalBox();
    const { prepared, context, close } = await prepare({
      resources: [personalRepo, secondRepo, otherRepo],
      personal: broker.credentials,
    });
    try {
      const minted = await prepared.startRunGitCredentialsMint();
      expect(minted?.bindings.map((binding) => binding.token)).toEqual([
        "person-pass",
        "app-token",
      ]);
      const personal = minted!.bindings[0]!;
      expect(personal.unavailable).toBeUndefined();
      expect(personal.closed?.repositoryUris).toEqual([SECOND_URI]);
      expect(personal.closed?.message).toContain("does not fall back to another GitHub identity");
      const routes = Object.fromEntries(
        personal.transport!.repositories.map((route) => [route.repositoryUri, route.brokerUri]),
      );
      expect(routes[PERSONAL_URI]).toBe(ROUTE);
      expect(routes[SECOND_URI]).toContain("/v1/git/personal/opengeni-your-github-unavailable");

      await prepared.attachGitCredentialRenewal(session as never, minted, {} as never);
      const renew = async () =>
        await Promise.all(
          context.renewals.gitCredentialRenewals.map(async (loop) => await loop.refreshNow()),
        );
      broker.state.pass = "person-pass-2";
      await renew();
      expect(files()).toEqual([["token", "person-pass-2"]]);
      // Access to the second one doesn't open it in this turn, and losing the
      // whole account still removes the pass.
      broker.state.refused = [];
      broker.state.pass = "person-pass-3";
      await renew();
      expect(files()).toEqual([["token", "person-pass-3"]]);
      broker.state.error = "personal GitHub Git connection is unavailable";
      await renew();
      expect(files()).toEqual([
        ["token-missing", expect.stringContaining("connection needs to be reconnected")],
      ]);
    } finally {
      await close();
      remove();
    }
  }, 60_000);

  test("losing one of two repositories mid-turn renews the pass for the other", async () => {
    const broker = personalBroker();
    const { session, files, remove } = renewalBox();
    const { prepared, context, close } = await prepare({
      resources: [personalRepo, secondRepo],
      personal: broker.credentials,
    });
    try {
      const minted = await prepared.startRunGitCredentialsMint();
      expect(minted?.bindings[0]?.closed).toBeUndefined();
      await prepared.attachGitCredentialRenewal(session as never, minted, {} as never);
      broker.state.refused = [SECOND_URI];
      broker.state.pass = "person-pass-2";
      await Promise.all(
        context.renewals.gitCredentialRenewals.map(async (loop) => await loop.refreshNow()),
      );
      expect(files()).toEqual([["token", "person-pass-2"]]);

      // Attaching another repository keeps the routes the box already uses.
      attached = [personalRepo, secondRepo, otherRepo];
      const next = await prepared.mintGitCredentialsForAttachedRepository(otherRepo);
      const personal = next!.bindings[0]!;
      expect(personal.token).toBe("person-pass-2");
      expect(personal.closed).toBeUndefined();
      expect(personal.transport!.repositories).toEqual([
        { repositoryUri: PERSONAL_URI, brokerUri: ROUTE },
        { repositoryUri: SECOND_URI, brokerUri: SECOND_ROUTE },
      ]);
    } finally {
      await close();
      remove();
    }
  }, 60_000);

  test("attaching during an outage keeps a closed repository closed, and renewal restores the other", async () => {
    const broker = personalBroker();
    broker.state.refused = [SECOND_URI];
    const { session, files, remove } = renewalBox();
    const { prepared, context, close } = await prepare({
      resources: [personalRepo, secondRepo],
      personal: broker.credentials,
    });
    try {
      const before = await prepared.startRunGitCredentialsMint();
      const { closed, transport } = before!.bindings[0]!;
      broker.state.error = "personal GitHub Git connection is unavailable";
      attached = [personalRepo, secondRepo, otherRepo];
      const minted = await prepared.mintGitCredentialsForAttachedRepository(otherRepo);
      const personal = minted!.bindings[0]!;
      expect(personal.unavailable).toContain("connection needs to be reconnected");
      expect(personal.closed).toEqual(closed!);
      expect(personal.transport).toEqual(transport!);

      await prepared.attachGitCredentialRenewal(session as never, minted, {} as never);
      broker.state.error = null;
      broker.state.refused = [];
      broker.state.pass = "person-pass-2";
      await Promise.all(
        context.renewals.gitCredentialRenewals.map(async (loop) => await loop.refreshNow()),
      );
      expect(files()).toContainEqual(["token", "person-pass-2"]);
    } finally {
      await close();
      remove();
    }
  }, 60_000);

  test("partial access back after an outage keeps the routes that worked before it", async () => {
    const broker = personalBroker();
    const { prepared, close } = await prepare({
      resources: [personalRepo, secondRepo],
      personal: broker.credentials,
    });
    try {
      const before = await prepared.startRunGitCredentialsMint();
      broker.state.error = "personal GitHub Git connection is unavailable";
      attached = [personalRepo, secondRepo, otherRepo];
      await prepared.mintGitCredentialsForAttachedRepository(otherRepo);
      broker.state.error = null;
      broker.state.refused = [SECOND_URI];
      const minted = await prepared.mintGitCredentialsForAttachedRepository(otherRepo);
      const personal = minted!.bindings[0]!;
      expect(personal.token).toBe("person-pass");
      expect(personal.closed).toBeUndefined();
      expect(personal.transport).toEqual(before!.bindings[0]!.transport!);
    } finally {
      await close();
    }
  });

  test("attaching a repository the person's access doesn't cover changes nothing", async () => {
    const broker = personalBroker();
    broker.state.refused = [SECOND_URI];
    const { prepared, close } = await prepare({
      resources: [personalRepo],
      personal: broker.credentials,
    });
    try {
      const before = await prepared.startRunGitCredentialsMint();
      attached = [personalRepo, secondRepo];
      expect(await prepared.mintGitCredentialsForAttachedRepository(secondRepo)).toBeUndefined();
      expect(await prepared.startRunGitCredentialsMint()).toBe(before!);
      broker.state.refused = [];
      const minted = await prepared.mintGitCredentialsForAttachedRepository(secondRepo);
      expect(minted?.bindings[0]?.closed).toBeUndefined();
      expect(minted?.bindings[0]?.transport?.repositories).toHaveLength(2);
    } finally {
      await close();
    }
  });

  test.each([
    ["connection_status_inactive", "connection needs to be reconnected"],
    ["grant_status_inactive", "connection needs to be reconnected"],
    ["owner_membership_inactive", "access to this workspace changed"],
    ["session_authority_epoch_changed", "who can use this chat changed"],
    ["session_identity_changed", null],
    ["accepted_snapshot_digest_changed", null],
    ["accepted_account_binding_changed", null],
    ["connection_identity_changed", null],
  ])("a %s denial keeps the turn running with the reason: %p", async (reason, shown) => {
    const { prepared, close } = await prepare();
    try {
      delegations = [personalDelegation];
      denial = reason;
      const mint = prepared.startRunGitCredentialsMint();
      if (shown) {
        const personal = (await mint)!.bindings.find(
          (binding) => binding.credentialBindingId === PERSONAL_BINDING,
        );
        expect(personal?.token).toBe("");
        expect(personal?.unavailable).toContain(shown);
      } else {
        await expect(mint).rejects.toThrow("connection authority is no longer current");
      }
    } finally {
      await close();
    }
  });

  test("contradicting delegations are an error, not missing access", async () => {
    const { prepared, close } = await prepare();
    try {
      delegations = [personalDelegation, personalDelegation];
      await expect(prepared.startRunGitCredentialsMint()).rejects.toThrow("delegation is invalid");
    } finally {
      await close();
    }
  });
});
