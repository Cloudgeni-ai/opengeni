import { describe, expect, mock, test } from "bun:test";
import * as realDb from "@opengeni/db";
import { resolveTurnExecutionPolicyV1 } from "@opengeni/config";
import type { GitCredentialsRequest, ResourceRef } from "@opengeni/contracts";
import { createObservability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import {
  connectedMachinePersonalGitBrokerOrigin,
  prepareRunCredentials,
  type PrepareRunCredentialsDeps,
} from "../src/activities/agent-turn/run-credentials";
import { createTurnContext } from "../src/activities/agent-turn/turn-context";

// Regression for a chat with Your GitHub repositories working on a Connected
// Machine: Git there used the machine's own credentials (or none), because
// only managed sandboxes received the person's Git broker credentials.

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const WORKSPACE = "22222222-2222-4222-8222-222222222222";
const SESSIONS = {
  bendik: "33333333-3333-4333-8333-3333333333a1",
  jorgen: "33333333-3333-4333-8333-3333333333b2",
};
const BINDINGS: Record<string, string> = {
  [SESSIONS.bendik]: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
  [SESSIONS.jorgen]: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaab2",
};
const ROUTE = (fill: string) => `https://api.example.test/v1/git/personal/${fill.repeat(43)}`;

const personalRepo = (credentialBindingId: string): ResourceRef => ({
  kind: "repository",
  uri: "https://github.com/octocat/private",
  ref: "main",
  provider: "github",
  connectionType: "github_personal",
  credentialBindingId,
  repositoryId: "101",
  access: "write",
});

// mock.module is process-wide: only this file's sessions get the fixtures.
const fixtureResources = new Map<string, ResourceRef[]>();
const realGetSessionRootId = realDb.getSessionRootId;
const realGetSessionResourcesForAuthority = realDb.getSessionResourcesForAuthority;
mock.module("@opengeni/db", () => ({
  ...realDb,
  getSessionRootId: async (...args: Parameters<typeof realGetSessionRootId>) =>
    fixtureResources.has(args[2]) ? args[2] : await realGetSessionRootId(...args),
  getSessionResourcesForAuthority: async (
    ...args: Parameters<typeof realGetSessionResourcesForAuthority>
  ) => fixtureResources.get(args[2]) ?? (await realGetSessionResourcesForAuthority(...args)),
}));

const settings = testSettings({
  sandboxBackend: "selfhosted",
  publicBaseUrl: "https://api.example.test",
  webBaseUrl: "https://app.example.test",
});
const policy = resolveTurnExecutionPolicyV1(settings, {
  modelId: settings.openaiModel,
  requestedModelId: null,
  modelSource: "session",
  reasoningEffort: "low",
  reasoningSource: "session",
});

async function prepare(
  sessionId: string,
  personalGitHubCredentials: PrepareRunCredentialsDeps["personalGitHubCredentials"],
) {
  const resources = [personalRepo(BINDINGS[sessionId]!)];
  fixtureResources.set(sessionId, resources);
  const turnId = `${sessionId.slice(0, -4)}7777`;
  const attemptId = `${sessionId.slice(0, -4)}8888`;
  const runSettings = settings;
  const context = createTurnContext({ settings: runSettings, cancellationRequestedAt: null });
  context.attempt.turnId = turnId;
  context.attempt.executionGeneration = 1;
  const prepared = await prepareRunCredentials({
    ...context,
    input: {
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId,
      turnId,
      attemptId,
      workflowId: "fixture-workflow",
      workflowRunId: "fixture-workflow-run",
      trigger: { kind: "next" },
    },
    settings: runSettings,
    db: {},
    observability: createObservability(runSettings, { component: "worker" }),
    connectionCredentials: undefined,
    personalGitHubCredentials,
    turn: {
      id: turnId,
      executionGeneration: 1,
      resources,
      mcpAccountBindings: [],
      personalConnectionDelegations: [],
      initiator: { kind: "subject", subjectId: "user:bendik", label: "Bendik" },
      initiatorContext: {},
    },
    session: { id: sessionId, mcpServers: [], metadata: {} },
    turnExecutionPolicy: policy,
    fileAuthoritySubjectId: null,
    runSettings,
    workspaceVariableSet: null,
    turnResources: resources,
    turnTools: [],
    requiredGeneratedVideoFiles: [],
    machinePrimary: true,
    activeSandboxBackend: "selfhosted",
    groupBoxBackend: "selfhosted",
    sandboxCreationBackend: "selfhosted",
    effectiveRunCredentialBackend: "selfhosted",
    connectionScope: { accountId: ACCOUNT, workspaceId: WORKSPACE },
    runWorkspaceMutationForSandbox: async (_sandbox, _operation, mutation) => await mutation(),
  } as unknown as PrepareRunCredentialsDeps);
  return { prepared, context };
}

function broker(pass: string, route: string, seen: GitCredentialsRequest[] = []) {
  return async (request: GitCredentialsRequest) => {
    seen.push(request);
    return {
      token: pass,
      expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      workspaceId: request.workspaceId,
      credentialBindingId: request.credentialBindingId,
      provider: "github" as const,
      providerHost: "github.com",
      transport: {
        kind: "http_broker" as const,
        repositories: [{ repositoryUri: "https://github.com/octocat/private", brokerUri: route }],
      },
    };
  };
}

/** Every Git config entry the environment carries: `GIT_CONFIG_PARAMETERS` words, then counted entries. */
function gitConfig(environment: Readonly<Record<string, string>>): Array<[string, string]> {
  const parameters = [
    ...(environment.GIT_CONFIG_PARAMETERS ?? "").matchAll(/'((?:[^']|'\\'')*)'/gu),
  ]
    .map((match) => match[1]!.replace(/'\\''/gu, "'"))
    .map((entry): [string, string] => {
      const split = entry.indexOf("=");
      return [entry.slice(0, split), entry.slice(split + 1)];
    });
  const counted = Array.from(
    { length: Number(environment.GIT_CONFIG_COUNT ?? 0) },
    (_, index): [string, string] => [
      environment[`GIT_CONFIG_KEY_${index}`]!,
      environment[`GIT_CONFIG_VALUE_${index}`]!,
    ],
  );
  return [...parameters, ...counted];
}

describe("Connected Machine commands carry the person's Git identity", () => {
  test("each command gets this attempt's broker pass and routes; each chat only its own", async () => {
    const seen: GitCredentialsRequest[] = [];
    const bendik = await prepare(SESSIONS.bendik, broker("pass-bendik", ROUTE("a"), seen));
    const jorgen = await prepare(SESSIONS.jorgen, broker("pass-jorgen", ROUTE("b")));
    try {
      // Nothing is minted until a command runs on the machine.
      expect(seen).toHaveLength(0);
      const environment = await bendik.prepared.transientExecEnvironment!();
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        sessionId: SESSIONS.bendik,
        attemptId: `${SESSIONS.bendik.slice(0, -4)}8888`,
        credentialBindingId: BINDINGS[SESSIONS.bendik],
      });
      expect(environment.OPENGENI_CODEMODE_TOKEN).toBeTruthy();
      expect(environment.OPENGENI_PERSONAL_GIT_PASS_0).toBe("pass-bendik");
      // gh on a supporting agent goes through the person's gateway with this pass.
      expect(JSON.parse(environment.OPENGENI_GITHUB_GATEWAY_REQUEST ?? "null")).toEqual({
        origin: "https://api.example.test",
        passEnv: "OPENGENI_PERSONAL_GIT_PASS_0",
      });
      expect(gitConfig(environment)).toContainEqual([
        `url.${ROUTE("a")}.insteadOf`,
        "https://github.com/octocat/private",
      ]);
      expect(gitConfig(environment)).toContainEqual([
        "credential.https://api.example.test.helper",
        "",
      ]);
      const other = await jorgen.prepared.transientExecEnvironment!();
      expect(other.OPENGENI_PERSONAL_GIT_PASS_0).toBe("pass-jorgen");
      expect(JSON.stringify(other)).not.toContain("pass-bendik");
      expect(JSON.stringify(environment)).not.toContain("pass-jorgen");
      // The pass never reaches the manifest environment.
      expect(JSON.stringify(bendik.prepared.sandboxEnvironment)).not.toContain("pass-bendik");
    } finally {
      for (const { context, prepared } of [bendik, jorgen]) {
        await context.renewals.codemodeTokenRenewal?.stop();
        prepared.runMcpCredentials.close();
      }
    }
  });

  test("routes a local deployment's minter builds on its loopback address reach the machine on the public origin", async () => {
    // A Connected-Machine-only or local deployment mints managed-sandbox routes
    // on http://127.0.0.1; they are moved to the public https origin before
    // validation, which refuses plain http.
    const local = `http://127.0.0.1:3000/v1/git/personal/${"c".repeat(43)}`;
    const { prepared, context } = await prepare(SESSIONS.bendik, broker("pass-local", local));
    try {
      const environment = await prepared.transientExecEnvironment!();
      expect(environment.OPENGENI_PERSONAL_GIT_PASS_0).toBe("pass-local");
      expect(gitConfig(environment)).toContainEqual([
        `url.https://api.example.test/v1/git/personal/${"c".repeat(43)}.insteadOf`,
        "https://github.com/octocat/private",
      ]);
      expect(JSON.stringify(environment)).not.toContain("127.0.0.1");
    } finally {
      await context.renewals.codemodeTokenRenewal?.stop();
      prepared.runMcpCredentials.close();
    }
  });

  test("when Your GitHub is unavailable Git gets the reason and the connect link", async () => {
    const { prepared, context } = await prepare(SESSIONS.bendik, async () => {
      throw new Error("personal GitHub Git connection is unavailable");
    });
    try {
      const environment = await prepared.transientExecEnvironment!();
      expect(
        Object.keys(environment).some((name) => name.startsWith("OPENGENI_PERSONAL_GIT_PASS")),
      ).toBe(false);
      const helper = gitConfig(environment).find(
        ([key, value]) => key.startsWith("credential.") && value.startsWith("!f()"),
      );
      expect(helper?.[1]).toContain("the person’s GitHub connection needs to be reconnected");
      expect(helper?.[1]).toContain(
        `https://app.example.test/workspaces/${WORKSPACE}/plugins?open=integration%3Agithub&github=personal`,
      );
      expect(environment.OPENGENI_CODEMODE_TOKEN).toBeTruthy();
    } finally {
      await context.renewals.codemodeTokenRenewal?.stop();
      prepared.runMcpCredentials.close();
    }
  });

  test("the machine reaches the broker at the public origin, never a local sandbox address", () => {
    expect(
      connectedMachinePersonalGitBrokerOrigin(
        testSettings({ sandboxBackend: "none", publicBaseUrl: "http://127.0.0.1:3000" }),
      ),
    ).toBeNull();
    expect(connectedMachinePersonalGitBrokerOrigin(settings)).toBe("https://api.example.test");
    expect(
      connectedMachinePersonalGitBrokerOrigin(
        testSettings({
          sandboxBackend: "docker",
          publicBaseUrl: "https://public.example.test/base",
          opengeniMcpUrl: "https://mcp.example.test/mcp",
        }),
      ),
    ).toBe("https://mcp.example.test");
    // The Linux Docker launcher's private http MCP bridge doesn't hide the public origin.
    expect(
      connectedMachinePersonalGitBrokerOrigin(
        testSettings({
          sandboxBackend: "docker",
          publicBaseUrl: "https://public.example.test",
          opengeniMcpUrl: "http://172.17.0.1:3000/mcp",
        }),
      ),
    ).toBe("https://public.example.test");
    expect(
      connectedMachinePersonalGitBrokerOrigin(
        testSettings({ sandboxBackend: "docker", publicBaseUrl: "http://10.0.0.5:8080" }),
      ),
    ).toBeNull();
  });
});
