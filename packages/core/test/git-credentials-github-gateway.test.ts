import { describe, expect, mock, test } from "bun:test";
import * as realDb from "@opengeni/db";
import type { GitCredentialsRequest, ResourceRef } from "@opengeni/contracts";
import { GITHUB_GATEWAY_REQUEST_ENV } from "@opengeni/runtime/sandbox";
import { testSettings } from "@opengeni/testing/settings";
import {
  isPersonalGitHubGatewayProxyClaims,
  openPersonalGitHubGitBrokerClaims,
  sealPersonalGitHubGitBrokerClaims,
} from "@opengeni/github";
import {
  acceptedPersonalRepositoriesForAttempt,
  createPersonalGitExecEnvironment,
  personalGitExecEnvironmentForAttempt,
  withPersonalGitHubGateway,
} from "../src/git-credentials";

// gh on a Connected Machine acts as the person (Your GitHub) through a proxy
// the machine's agent runs for the command; the worker and run_on ask for it
// through the command's transient environment.

const ORIGIN = "https://api.example.test";
const ROUTE = `${ORIGIN}/v1/git/personal/${"a".repeat(43)}`;
const SETUP_URL = "https://app.example.test/setup";
const PASS = "OPENGENI_PERSONAL_GIT_PASS_0";

function request(environment: Readonly<Record<string, string>>): unknown {
  const encoded = environment[GITHUB_GATEWAY_REQUEST_ENV];
  return encoded === undefined ? undefined : JSON.parse(encoded);
}

function binding(token: string) {
  return {
    credentialBindingId: `binding-${token}`,
    provider: "github" as const,
    token,
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    transport: {
      kind: "http_broker" as const,
      repositories: [{ repositoryUri: "https://github.com/octocat/private", brokerUri: ROUTE }],
    },
  };
}

describe("the gh gateway request", () => {
  test("names the one pass and the gateway origin, never the pass itself", () => {
    const environment = withPersonalGitHubGateway({ [PASS]: "secret-pass" }, ORIGIN, "unused");
    expect(request(environment)).toEqual({ origin: ORIGIN, passEnv: PASS });
    expect(environment[GITHUB_GATEWAY_REQUEST_ENV]).not.toContain("secret-pass");
  });

  test("the proxy's own pass, when one is made, travels in the request beside the command's", () => {
    const seen: string[] = [];
    const environment = withPersonalGitHubGateway(
      { [PASS]: "secret-pass" },
      ORIGIN,
      "unused",
      (pass) => {
        seen.push(pass);
        return "proxy-pass";
      },
    );
    expect(seen).toEqual(["secret-pass"]);
    expect(request(environment)).toEqual({
      origin: ORIGIN,
      passEnv: PASS,
      proxyPass: "proxy-pass",
    });
    // None made: the proxy uses the command's pass.
    const without = withPersonalGitHubGateway({ [PASS]: "p" }, ORIGIN, "unused", () => null);
    expect(request(without)).toEqual({ origin: ORIGIN, passEnv: PASS });
  });

  test("without a pass or an origin gh fails with the message", () => {
    expect(request(withPersonalGitHubGateway({}, ORIGIN, "Reconnect."))).toEqual({
      unavailableMessage: "Reconnect.",
    });
    expect(request(withPersonalGitHubGateway({ [PASS]: "p" }, null, "Reconnect."))).toEqual({
      unavailableMessage: "Reconnect.",
    });
  });

  test("with two accounts gh can't pick one, so it fails instead", () => {
    const environment = withPersonalGitHubGateway(
      { [PASS]: "a", OPENGENI_PERSONAL_GIT_PASS_1: "b" },
      ORIGIN,
      "unused",
    );
    expect(JSON.stringify(request(environment))).toContain("more than one Your GitHub account");
  });

  test("the provider asks for the gateway with its pass, and the reason when it can't", async () => {
    const served = await createPersonalGitExecEnvironment({
      mint: async () => [binding("pass-A")],
      repositoryUris: ["https://github.com/octocat/private"],
      brokerOrigin: ORIGIN,
      setupUrl: SETUP_URL,
      githubGateway: true,
    })();
    expect(served[PASS]).toBe("pass-A");
    expect(request(served)).toEqual({ origin: ORIGIN, passEnv: PASS });

    const failed = await createPersonalGitExecEnvironment({
      mint: async () => {
        throw new Error("personal GitHub connection requires reconnect");
      },
      repositoryUris: ["https://github.com/octocat/private"],
      brokerOrigin: ORIGIN,
      setupUrl: SETUP_URL,
      githubGateway: true,
    })();
    const unavailable = request(failed) as { unavailableMessage?: string };
    expect(unavailable.unavailableMessage).toContain("Opengeni");
    expect(Object.keys(failed).some((name) => name.startsWith("OPENGENI_PERSONAL_GIT_PASS"))).toBe(
      false,
    );

    const unreachable = await createPersonalGitExecEnvironment({
      mint: async () => [binding("pass-A")],
      repositoryUris: ["https://github.com/octocat/private"],
      brokerOrigin: null,
      setupUrl: SETUP_URL,
      githubGateway: true,
    })();
    expect(request(unreachable)).toHaveProperty("unavailableMessage");
  });

  test("without the option the environment is exactly as before", async () => {
    const environment = await createPersonalGitExecEnvironment({
      mint: async () => [binding("pass-A")],
      repositoryUris: ["https://github.com/octocat/private"],
      brokerOrigin: ORIGIN,
      setupUrl: SETUP_URL,
    })();
    expect(environment[GITHUB_GATEWAY_REQUEST_ENV]).toBeUndefined();
  });
});

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const WORKSPACE = "22222222-2222-4222-8222-222222222222";
const SESSION = "33333333-3333-4333-8333-3333333333c3";
const ATTEMPT = "44444444-4444-4444-8444-4444444444c3";
const BINDING = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaac3";
const OTHER_BINDING = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaad4";

const repository = (
  uri: string,
  credentialBindingId: string,
  connectionType: "github_personal" | "github_app" = "github_personal",
): ResourceRef =>
  ({
    kind: "repository",
    uri,
    ref: "main",
    provider: "github",
    connectionType,
    credentialBindingId,
    repositoryId: "101",
    access: "write",
  }) as ResourceRef;

const acceptedTurn = (uris: string[], credentialBindingId = BINDING) => ({
  id: "55555555-5555-4555-8555-5555555555c3",
  executionGeneration: 1,
  initiator: { kind: "subject", subjectId: "user:bendik", label: "Bendik" },
  initiatorContext: {},
  personalConnectionDelegations: [
    {
      connectionType: "github_personal",
      personalGitHubRepositorySelection: {
        credentialBindingId,
        connectionAuthorityGeneration: 1,
        selectionGeneration: 1,
        repositories: uris.map((canonicalUrl, index) => ({
          repositoryId: String(101 + index),
          fullName: canonicalUrl.replace("https://github.com/", ""),
          canonicalUrl,
          ref: "main",
          access: "write",
          selectionGeneration: 1,
        })),
      },
    },
  ],
});

describe("run_on's Your GitHub for one exact attempt", () => {
  test("only accepted repositories still attached, under the accepted binding", () => {
    const turn = acceptedTurn([
      "https://github.com/octocat/private",
      "https://github.com/octocat/detached",
    ]);
    const live = [
      repository("https://github.com/octocat/private.git", BINDING),
      repository("https://github.com/octocat/rebound", OTHER_BINDING),
      repository("https://github.com/octocat/unaccepted", BINDING),
      repository("https://github.com/octocat/app", BINDING, "github_app"),
    ];
    const turnWithRebound = acceptedTurn(["https://github.com/octocat/rebound"]);
    expect(
      acceptedPersonalRepositoriesForAttempt(turn as never, live).map((resource) => resource.uri),
    ).toEqual(["https://github.com/octocat/private.git"]);
    // Accepted under one binding, now attached under another: not this attempt's.
    expect(acceptedPersonalRepositoriesForAttempt(turnWithRebound as never, live)).toEqual([]);
    expect(
      acceptedPersonalRepositoriesForAttempt({ personalConnectionDelegations: [] }, live),
    ).toEqual([]);
  });

  const turns = new Map<string, unknown>();
  const resources = new Map<string, ResourceRef[]>();
  const realTurn = realDb.getSessionTurnForAttempt;
  const realResources = realDb.getSessionResourcesForAuthority;
  const realRoot = realDb.getSessionRootId;
  mock.module("@opengeni/db", () => ({
    ...realDb,
    getSessionTurnForAttempt: async (...args: Parameters<typeof realTurn>) =>
      turns.has(args[2]) ? turns.get(args[2]) : await realTurn(...args),
    getSessionResourcesForAuthority: async (...args: Parameters<typeof realResources>) =>
      resources.get(args[2]) ?? (await realResources(...args)),
    getSessionRootId: async (...args: Parameters<typeof realRoot>) =>
      turns.has(args[2]) ? args[2] : await realRoot(...args),
  }));

  test("mints for that attempt's repositories and asks for the gh gateway", async () => {
    turns.set(SESSION, acceptedTurn(["https://github.com/octocat/private"]));
    resources.set(SESSION, [
      repository("https://github.com/octocat/private", BINDING),
      repository("https://github.com/octocat/unaccepted", BINDING),
    ]);
    const seen: GitCredentialsRequest[] = [];
    const environment = await personalGitExecEnvironmentForAttempt({
      db: {} as never,
      settings: testSettings({
        sandboxBackend: "selfhosted",
        publicBaseUrl: ORIGIN,
        webBaseUrl: "https://app.example.test",
      }),
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: SESSION,
      attemptId: ATTEMPT,
      personalGitHubCredentials: async (gitRequest) => {
        seen.push(gitRequest);
        return {
          token: "pass-run-on",
          expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
          workspaceId: gitRequest.workspaceId,
          credentialBindingId: gitRequest.credentialBindingId,
          provider: "github" as const,
          providerHost: "github.com",
          transport: {
            kind: "http_broker" as const,
            repositories: [
              { repositoryUri: "https://github.com/octocat/private", brokerUri: ROUTE },
            ],
          },
        };
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      sessionId: SESSION,
      attemptId: ATTEMPT,
      credentialBindingId: BINDING,
    });
    // Not covered by the turn's access: never asked for, and Git for it stops
    // with the reason instead of running as the machine.
    expect(JSON.stringify(seen[0])).not.toContain("unaccepted");
    const configured = JSON.stringify(environment);
    expect(configured).toContain("https://github.com/octocat/unaccepted");
    expect(configured).toContain("Opengeni: this repository is used as the person");
    expect(environment?.[PASS]).toBe("pass-run-on");
    expect(request(environment ?? {})).toEqual({ origin: ORIGIN, passEnv: PASS });
  });

  test("run_on gives the gh proxy its own renewable pass for the command's", async () => {
    turns.set(SESSION, acceptedTurn(["https://github.com/octocat/private"]));
    resources.set(SESSION, [repository("https://github.com/octocat/private", BINDING)]);
    const secret = "integrations-state-secret-for-proxy-pass-test-0123456789";
    const now = Math.floor(Date.now() / 1_000);
    const commandPass = sealPersonalGitHubGitBrokerClaims(secret, {
      version: 1,
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: SESSION,
      rootSessionId: SESSION,
      turnId: "turn-1",
      attemptId: ATTEMPT,
      executionGeneration: 1,
      originWorkspaceId: WORKSPACE,
      connectionId: "connection-1",
      connectionAuthorityGeneration: 1,
      ownerSubjectId: "person",
      credentialBindingId: BINDING,
      selectionGeneration: 1,
      nonce: "command",
      issuedAt: now,
      expiresAt: now + 300,
    });
    const environment = await personalGitExecEnvironmentForAttempt({
      db: {} as never,
      settings: testSettings({
        sandboxBackend: "selfhosted",
        publicBaseUrl: ORIGIN,
        webBaseUrl: "https://app.example.test",
        githubPersonalOauthEnabled: true,
        integrationsStateSecret: secret,
      }),
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: SESSION,
      attemptId: ATTEMPT,
      personalGitHubCredentials: async (gitRequest) => ({
        token: commandPass,
        expiresAt: new Date((now + 300) * 1_000).toISOString(),
        workspaceId: gitRequest.workspaceId,
        credentialBindingId: gitRequest.credentialBindingId,
        provider: "github" as const,
        providerHost: "github.com",
        transport: {
          kind: "http_broker" as const,
          repositories: [{ repositoryUri: "https://github.com/octocat/private", brokerUri: ROUTE }],
        },
      }),
    });
    expect(environment?.[PASS]).toBe(commandPass);
    const asked = request(environment ?? {}) as { proxyPass?: string };
    expect(asked).toMatchObject({ origin: ORIGIN, passEnv: PASS });
    // Not the command's pass, and only it is renewable.
    expect(asked.proxyPass).toBeString();
    expect(asked.proxyPass).not.toBe(commandPass);
    const own = openPersonalGitHubGitBrokerClaims(secret, asked.proxyPass!);
    expect(own?.attemptId).toBe(ATTEMPT);
    expect(own?.expiresAt).toBe(now + 300);
    expect(own && isPersonalGitHubGatewayProxyClaims(own)).toBe(true);
    const command = openPersonalGitHubGitBrokerClaims(secret, commandPass);
    expect(command && isPersonalGitHubGatewayProxyClaims(command)).toBe(false);
  });

  test("an accepted repository detached since fails with the reason, never as the machine", async () => {
    const session = "33333333-3333-4333-8333-3333333333f6";
    turns.set(session, acceptedTurn(["https://github.com/octocat/detached"]));
    resources.set(session, []);
    const environment = await personalGitExecEnvironmentForAttempt({
      db: {} as never,
      settings: testSettings({
        sandboxBackend: "selfhosted",
        publicBaseUrl: ORIGIN,
        webBaseUrl: "https://app.example.test",
      }),
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: session,
      attemptId: ATTEMPT,
      personalGitHubCredentials: async () => {
        throw new Error("must not mint a detached repository");
      },
    });
    expect(environment).toBeDefined();
    expect(JSON.stringify(environment)).toContain("octocat/detached");
    expect(JSON.stringify(environment)).not.toContain("pass-");
    expect(request(environment ?? {})).toMatchObject({
      unavailableMessage: expect.any(String),
    });
  });

  test("an attempt that is no longer live is refused in a chat with Your GitHub, never run as the machine", async () => {
    const session = "33333333-3333-4333-8333-3333333333f7";
    turns.set(session, null);
    const prepare = () =>
      personalGitExecEnvironmentForAttempt({
        db: {} as never,
        settings: testSettings({ publicBaseUrl: ORIGIN }),
        accountId: ACCOUNT,
        workspaceId: WORKSPACE,
        sessionId: session,
        attemptId: ATTEMPT,
        personalGitHubCredentials: async () => {
          throw new Error("must not mint");
        },
      });
    resources.set(session, [repository("https://github.com/octocat/private", BINDING)]);
    await expect(prepare()).rejects.toThrow("no longer live");
    // A chat without Your GitHub is not this environment's to refuse.
    resources.set(session, []);
    expect(await prepare()).toBeUndefined();
  });

  test("an attempt without Your GitHub repositories runs as before", async () => {
    const session = "33333333-3333-4333-8333-3333333333e5";
    turns.set(session, { ...acceptedTurn([]), personalConnectionDelegations: [] });
    resources.set(session, [repository("https://github.com/octocat/private", BINDING)]);
    const environment = await personalGitExecEnvironmentForAttempt({
      db: {} as never,
      settings: testSettings({ publicBaseUrl: ORIGIN }),
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: session,
      attemptId: ATTEMPT,
      personalGitHubCredentials: async () => {
        throw new Error("must not mint");
      },
    });
    expect(environment).toBeUndefined();
  });
});
