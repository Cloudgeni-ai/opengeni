import { describe, expect, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import {
  assertGitCredentialRenewalTransportUnchanged,
  gitCredentialAuthorityForTurn,
  mintRunGitCredentialBinding,
  mintRunGitCredentials,
  repositoryCommitIdentity,
  sandboxEnvironmentForRun,
} from "../src/activities/environment";
import type { GitCredentialsRequest, ResourceRef } from "@opengeni/contracts";
import { PersonalGitHubUnavailableError } from "@opengeni/core/git-credentials";

const scope = {
  accountId: "00000000-0000-4000-8000-000000000001",
  workspaceId: "00000000-0000-4000-8000-000000000002",
};

const authority = {
  sessionId: "00000000-0000-4000-8000-000000000003",
  rootSessionId: "00000000-0000-4000-8000-000000000004",
  turnId: "00000000-0000-4000-8000-000000000005",
  attemptId: "00000000-0000-4000-8000-000000000006",
  executionGeneration: 7,
  initiator: { kind: "subject" as const, subjectId: "host:user:42", label: "Operator" },
  initiatorContext: { source: "embedded-host", delegatedBy: "host:user:7" },
};

const provisionedSettings = () => testSettings({ sandboxBackend: "docker" });

describe("sandbox git credentials", () => {
  test("routes personal GitHub only through the dedicated broker consumer", async () => {
    let genericBrokerCalled = false;
    let personalBrokerCalled = false;
    const minted = await mintRunGitCredentials(
      provisionedSettings(),
      [
        {
          kind: "repository",
          uri: "https://github.com/octocat/private-repository",
          ref: "main",
          provider: "github",
          connectionType: "github_personal",
          credentialBindingId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          repositoryId: "9007199254740993123",
          access: "read",
        },
      ],
      {
        scope,
        authority,
        gitCredentials: async (input) => {
          genericBrokerCalled = true;
          return { token: "must-not-be-minted", workspaceId: input.workspaceId };
        },
        personalGitHubCredentials: async (input) => {
          personalBrokerCalled = true;
          return {
            token: "opaque-broker-bearer",
            workspaceId: input.workspaceId,
            credentialBindingId: input.credentialBindingId,
            provider: "github",
            providerHost: "github.com",
            transport: {
              kind: "http_broker",
              repositories: [
                {
                  repositoryUri: "https://github.com/octocat/private-repository",
                  brokerUri: "https://app.opengeni.ai/v1/git/personal/opaque-route",
                },
              ],
            },
          };
        },
      },
    );
    expect(minted?.bindings).toHaveLength(1);
    expect(minted?.bindings[0]?.transport?.kind).toBe("http_broker");
    expect(genericBrokerCalled).toBe(false);
    expect(personalBrokerCalled).toBe(true);
  });

  test("fails closed when an admitted personal repository has no dedicated consumer", async () => {
    await expect(
      mintRunGitCredentials(
        provisionedSettings(),
        [
          {
            kind: "repository",
            uri: "https://github.com/octocat/private-repository",
            ref: "main",
            provider: "github",
            connectionType: "github_personal",
            credentialBindingId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            repositoryId: "9007199254740993123",
            access: "read",
          },
        ],
        { scope, authority },
      ),
    ).rejects.toThrow("personal GitHub Git broker is unavailable");
  });

  test("a managed sandbox gets the person's binding as unavailable beside a working App binding", async () => {
    const personal = {
      kind: "repository" as const,
      uri: "https://github.com/octocat/private-repository",
      ref: "main",
      provider: "github" as const,
      connectionType: "github_personal" as const,
      credentialBindingId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      repositoryId: "9007199254740993123",
      access: "write" as const,
    };
    const app = {
      kind: "repository" as const,
      uri: "https://github.com/acme/app-repository",
      ref: "main",
      provider: "github" as const,
      credentialBindingId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      githubInstallationId: 42,
      githubRepositoryId: 43,
    };
    const appRequests: string[][] = [];
    const mint = async (personalError: Error) =>
      await mintRunGitCredentials(provisionedSettings(), [personal, app], {
        scope,
        authority,
        authorizeGitHubTokenMint: async () => undefined,
        personalGitHubUnavailable: { brokerOrigin: "https://app.opengeni.ai", setupUrl: null },
        personalGitHubCredentials: async () => {
          throw personalError;
        },
        gitCredentials: async (input) => {
          appRequests.push(input.repositoryRefs!.map((ref) => ref.uri));
          return {
            token: "app-token",
            workspaceId: input.workspaceId,
            credentialBindingId: input.credentialBindingId,
            provider: "github",
            providerHost: "github.com",
          };
        },
      });
    const minted = await mint(
      new PersonalGitHubUnavailableError("personal GitHub Git delegation is unavailable"),
    );
    expect(minted?.bindings).toHaveLength(2);
    expect(minted?.bindings).toContainEqual(
      expect.objectContaining({
        credentialBindingId: personal.credentialBindingId,
        token: "",
        unavailable: expect.stringContaining("was not given the person’s Your GitHub access"),
      }),
    );
    expect(minted?.bindings).toContainEqual(
      expect.objectContaining({
        credentialBindingId: app.credentialBindingId,
        token: "app-token",
      }),
    );
    // The App is never asked for the person's repository.
    expect(appRequests).toEqual([[app.uri]]);
    // Any other failure still ends the mint.
    await expect(mint(new Error("database is down"))).rejects.toThrow("database is down");
  });

  test("a repository the person's access doesn't cover is closed while the others are minted", async () => {
    const personal = (name: string, repositoryId: string) => ({
      kind: "repository" as const,
      uri: `https://github.com/octocat/${name}`,
      ref: "main",
      provider: "github" as const,
      connectionType: "github_personal" as const,
      credentialBindingId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      repositoryId,
      access: "write" as const,
    });
    const covered = personal("covered", "101");
    const uncovered = personal("uncovered", "102");
    const minterFor = (accepted: string[]) => {
      const requests: string[][] = [];
      return {
        requests,
        personalGitHubCredentials: async (input: GitCredentialsRequest) => {
          const uris = input.repositoryRefs!.map((ref) => ref.uri);
          requests.push(uris);
          const refused = uris.filter((uri) => !accepted.includes(uri));
          if (refused.length > 0) {
            throw new PersonalGitHubUnavailableError(
              "personal GitHub Git request exceeds the accepted repository authority",
              refused,
            );
          }
          return {
            token: "person-pass",
            workspaceId: input.workspaceId,
            credentialBindingId: input.credentialBindingId,
            provider: "github" as const,
            providerHost: "github.com",
            transport: {
              kind: "http_broker" as const,
              repositories: uris.map((repositoryUri) => ({
                repositoryUri,
                brokerUri: `https://app.opengeni.ai/v1/git/personal/${repositoryUri.split("/").at(-1)}`,
              })),
            },
          };
        },
      };
    };
    const options = {
      scope,
      authority,
      gitCredentials: async () => {
        throw new Error("the host must not be asked for the person's repository");
      },
    };
    const personalGitHubUnavailable = {
      brokerOrigin: "https://app.opengeni.ai",
      setupUrl: "https://app.opengeni.ai/settings",
    };

    const minter = minterFor([covered.uri]);
    const minted = await mintRunGitCredentials(provisionedSettings(), [uncovered, covered], {
      ...options,
      personalGitHubUnavailable,
      personalGitHubCredentials: minter.personalGitHubCredentials,
    });
    expect(minter.requests).toEqual([[uncovered.uri, covered.uri], [covered.uri]]);
    expect(minted?.bindings).toHaveLength(1);
    const binding = minted!.bindings[0]!;
    expect(binding.token).toBe("person-pass");
    expect(binding.unavailable).toBeUndefined();
    expect(binding.closed?.repositoryUris).toEqual([uncovered.uri]);
    expect(binding.closed?.message).toContain("does not fall back to another GitHub identity");
    expect(binding.transport?.repositories).toEqual([
      {
        repositoryUri: covered.uri,
        brokerUri: "https://app.opengeni.ai/v1/git/personal/covered",
      },
      {
        repositoryUri: uncovered.uri,
        brokerUri: expect.stringContaining("/v1/git/personal/opengeni-your-github-unavailable"),
      },
    ]);

    // None covered: the whole binding is unavailable, as before.
    const none = await mintRunGitCredentials(provisionedSettings(), [uncovered], {
      ...options,
      personalGitHubUnavailable,
      personalGitHubCredentials: minterFor([]).personalGitHubCredentials,
    });
    expect(none?.bindings).toEqual([
      expect.objectContaining({ token: "", unavailable: expect.any(String) }),
    ]);
    expect(none?.bindings[0]?.closed).toBeUndefined();

    // A run that can't show the reason is still refused as a whole.
    await expect(
      mintRunGitCredentials(provisionedSettings(), [uncovered, covered], {
        ...options,
        personalGitHubCredentials: minterFor([covered.uri]).personalGitHubCredentials,
      }),
    ).rejects.toThrow("exceeds the accepted repository authority");
  });

  test("mixes personal and App repositories with one commit identity per binding", async () => {
    const personal = {
      kind: "repository" as const,
      uri: "https://github.com/octocat/private-repository",
      ref: "main",
      provider: "github" as const,
      connectionType: "github_personal" as const,
      credentialBindingId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      repositoryId: "9007199254740993123",
      access: "write" as const,
    };
    const app = {
      kind: "repository" as const,
      uri: "https://github.com/acme/app-repository",
      ref: "main",
      provider: "github" as const,
      credentialBindingId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      githubInstallationId: 42,
      githubRepositoryId: 43,
    };
    for (const resources of [
      [personal, app],
      [app, personal],
    ]) {
      await expect(
        mintRunGitCredentials(provisionedSettings(), resources, {
          scope,
          authority,
          authorizeGitHubTokenMint: async () => undefined,
          personalGitHubCredentials: async (input) => ({
            token: "personal-broker",
            workspaceId: input.workspaceId,
            credentialBindingId: input.credentialBindingId,
            provider: "github",
            providerHost: "github.com",
            identity: { name: "octocat", email: "1+octocat@users.noreply.github.com" },
            transport: {
              kind: "http_broker",
              repositories: [
                {
                  repositoryUri: personal.uri,
                  brokerUri: "https://app.opengeni.ai/v1/git/personal/personal-route",
                },
              ],
            },
          }),
          gitCredentials: async (input) => ({
            token: "app-token",
            workspaceId: input.workspaceId,
            credentialBindingId: input.credentialBindingId,
            provider: "github",
            providerHost: "github.com",
            identity: { name: "opengeni[bot]", email: "42+opengeni[bot]@users.noreply.github.com" },
          }),
        }),
      ).resolves.toMatchObject({
        bindings: expect.arrayContaining([
          expect.objectContaining({
            credentialBindingId: personal.credentialBindingId,
            identity: { name: "octocat", email: "1+octocat@users.noreply.github.com" },
          }),
          expect.objectContaining({
            credentialBindingId: app.credentialBindingId,
            identity: { name: "opengeni[bot]", email: "42+opengeni[bot]@users.noreply.github.com" },
          }),
        ]),
      });
    }
  });

  test("a deployment identity stays the App default but never overrides the person's identity", () => {
    const deploymentSettings = testSettings({
      sandboxBackend: "docker",
      gitAuthorName: "Deploy Bot",
      gitAuthorEmail: "deploy@example.com",
      githubAppId: "12345",
      githubAppSlug: "opengeni-test",
    });
    const personalIdentity = { name: "octocat", email: "1+octocat@users.noreply.github.com" };
    expect(
      repositoryCommitIdentity(
        deploymentSettings,
        { provider: "github", personalGitHub: true },
        personalIdentity,
      ),
    ).toEqual(personalIdentity);
    // App repositories get the deployment identity in their own config, so
    // they never depend on what a box's pinned env carries.
    expect(
      repositoryCommitIdentity(
        deploymentSettings,
        { provider: "github", personalGitHub: false },
        null,
      ),
    ).toEqual({ name: "Deploy Bot", email: "deploy@example.com" });
    // A separately configured committer travels with the identity.
    expect(
      repositoryCommitIdentity(
        testSettings({
          sandboxBackend: "docker",
          gitAuthorName: "Deploy Bot",
          gitAuthorEmail: "deploy@example.com",
          gitCommitterName: "Release Bot",
          gitCommitterEmail: "release@example.com",
        }),
        { provider: "github", personalGitHub: false },
        null,
      ),
    ).toEqual({
      name: "Deploy Bot",
      email: "deploy@example.com",
      committer: { name: "Release Bot", email: "release@example.com" },
    });
    // A partial deployment identity keeps its half and fills the other.
    expect(
      repositoryCommitIdentity(
        testSettings({
          sandboxBackend: "docker",
          gitAuthorName: undefined,
          gitAuthorEmail: "deploy@example.com",
          githubAppId: "12345",
          githubAppSlug: "opengeni-test",
        }),
        { provider: "github", personalGitHub: false },
        null,
      ),
    ).toEqual({ name: "opengeni-test[bot]", email: "deploy@example.com" });
    const appSettings = testSettings({
      sandboxBackend: "docker",
      gitAuthorName: undefined,
      gitAuthorEmail: undefined,
      githubAppId: "12345",
      githubAppSlug: "opengeni-test",
    });
    expect(
      repositoryCommitIdentity(appSettings, { provider: "github", personalGitHub: false }, null),
    ).toEqual({
      name: "opengeni-test[bot]",
      email: "12345+opengeni-test[bot]@users.noreply.github.com",
    });
    // A personal repository without a broker identity has none (never the bot).
    expect(
      repositoryCommitIdentity(appSettings, { provider: "github", personalGitHub: true }, null),
    ).toBeNull();
  });

  test("derives child-session and root-session lineage from the admitted turn", () => {
    const derived = gitCredentialAuthorityForTurn({
      sessionId: authority.sessionId,
      rootSessionId: authority.rootSessionId,
      attemptId: authority.attemptId,
      turn: {
        id: authority.turnId,
        executionGeneration: authority.executionGeneration,
        initiator: authority.initiator,
        initiatorContext: authority.initiatorContext,
      },
    });

    expect(derived).toEqual(authority);
    expect(derived.sessionId).not.toBe(derived.rootSessionId);
  });

  test("rechecks GitHub workspace authorization immediately before every direct token mint", async () => {
    const events: string[] = [];
    const resources: ResourceRef[] = [
      {
        kind: "repository",
        uri: "https://github.com/acme/private.git",
        ref: "main",
        provider: "github",
        githubInstallationId: 123,
        githubRepositoryId: 456,
      },
    ];

    const result = await mintRunGitCredentials(provisionedSettings(), resources, {
      scope,
      authority,
      authorizeGitHubTokenMint: async (selection) => {
        events.push("authorize");
        expect(selection).toEqual({
          credentialBindingId: "github-installation:123",
          installationId: 123,
          repositoryIds: [456],
          repositoryRefs: [
            {
              uri: "https://github.com/acme/private.git",
              ref: "main",
              provider: "github",
              repositoryId: 456,
              installationId: 123,
            },
          ],
        });
      },
      gitCredentials: async (input) => {
        events.push("mint");
        return { token: "ghs_renewed", workspaceId: input.workspaceId };
      },
    });

    expect(events).toEqual(["authorize", "mint"]);
    expect(result?.gitTokens).toEqual({ github: "ghs_renewed" });
  });

  test("does not call the credential broker when the current GitHub binding is rejected", async () => {
    let brokerCalled = false;
    await expect(
      mintRunGitCredentials(
        provisionedSettings(),
        [
          {
            kind: "repository",
            uri: "https://github.com/acme/private.git",
            ref: "main",
            provider: "github",
            githubInstallationId: 123,
            githubRepositoryId: 456,
          },
        ],
        {
          scope,
          authority,
          authorizeGitHubTokenMint: async () => {
            throw new Error("workspace binding revoked");
          },
          gitCredentials: async (input) => {
            brokerCalled = true;
            return { token: "must-not-be-minted", workspaceId: input.workspaceId };
          },
        },
      ),
    ).rejects.toThrow("workspace binding revoked");
    expect(brokerCalled).toBe(false);
  });

  test("keeps GitHub host credential legacy fields unchanged and adds repositoryRefs", async () => {
    const calls: GitCredentialsRequest[] = [];
    const result = await sandboxEnvironmentForRun(
      provisionedSettings(),
      [
        {
          kind: "repository",
          uri: "https://github.com/acme/private.git",
          ref: "main",
          provider: "github",
          githubInstallationId: 123,
          githubRepositoryId: 456,
          connectionId: "github-connection",
        },
      ],
      {
        scope,
        authority,
        gitCredentials: async (input) => {
          calls.push(input);
          return {
            token: "ghs_brokered",
            workspaceId: input.workspaceId,
            expiresAt: "2026-07-14T11:00:00Z",
          };
        },
      },
    );

    expect(calls).toEqual([
      {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        ...authority,
        purpose: "token",
        installationId: 123,
        repositoryIds: [456],
        repositoryRefs: [
          {
            provider: "github",
            uri: "https://github.com/acme/private.git",
            ref: "main",
            repositoryId: 456,
            installationId: 123,
            connectionId: "github-connection",
          },
        ],
      },
    ]);
    expect(result.gitToken).toBe("ghs_brokered");
    expect(result.gitTokens).toEqual({ github: "ghs_brokered" });
    expect(result.gitTokenExpiresAt).toEqual({ github: "2026-07-14T11:00:00.000Z" });
    expect(Object.values(result.environment)).not.toContain("ghs_brokered");
  });

  test("rejects invalid broker expiry metadata before any token reaches the sandbox", async () => {
    await expect(
      sandboxEnvironmentForRun(
        provisionedSettings(),
        [
          {
            kind: "repository",
            uri: "https://github.com/acme/private.git",
            ref: "main",
            provider: "github",
            githubInstallationId: 123,
            githubRepositoryId: 456,
          },
        ],
        {
          scope,
          authority,
          gitCredentials: async (input) => ({
            token: "must-not-be-returned",
            workspaceId: input.workspaceId,
            expiresAt: "not-a-date",
          }),
        },
      ),
    ).rejects.toThrow("connection-credential provider (github) returned an invalid expiresAt");
  });

  test("marshals non-GitHub provider credential requests with repositoryRefs", async () => {
    const calls: GitCredentialsRequest[] = [];
    const resources: ResourceRef[] = [
      {
        kind: "repository",
        uri: "https://gitlab.com/acme/private.git",
        ref: "main",
        provider: "gitlab",
        repositoryId: "gl-456",
        connectionId: "gitlab-connection",
      },
      {
        kind: "repository",
        uri: "https://dev.azure.com/acme/project/_git/private",
        ref: "main",
        provider: "azure_devops",
        repositoryId: "az-repo-789",
        projectId: "project",
        connectionId: "ado-connection",
      },
    ];

    const result = await sandboxEnvironmentForRun(provisionedSettings(), resources, {
      scope,
      authority,
      gitCredentials: async (input) => {
        calls.push(input);
        return {
          token: `${input.provider}-token`,
          workspaceId: input.workspaceId,
          ...(input.provider === "gitlab"
            ? { identity: { name: "GitLab Bot", email: "gitlab-bot@example.com" } }
            : {}),
        };
      },
    });

    expect(calls).toEqual([
      {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        ...authority,
        provider: "gitlab",
        purpose: "token",
        installationId: 0,
        repositoryIds: [],
        repositoryRefs: [
          {
            provider: "gitlab",
            uri: "https://gitlab.com/acme/private.git",
            ref: "main",
            repositoryId: "gl-456",
            connectionId: "gitlab-connection",
          },
        ],
      },
      {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        ...authority,
        provider: "azure_devops",
        purpose: "token",
        installationId: 0,
        repositoryIds: [],
        repositoryRefs: [
          {
            provider: "azure_devops",
            uri: "https://dev.azure.com/acme/project/_git/private",
            ref: "main",
            repositoryId: "az-repo-789",
            projectId: "project",
            connectionId: "ado-connection",
          },
        ],
      },
    ]);
    expect(result.gitToken).toBeUndefined();
    expect(result.gitTokens).toEqual({
      gitlab: "gitlab-token",
      azure_devops: "azure_devops-token",
    });
    // Commit identity is per binding, never box-wide manifest env.
    expect(result.environment.GIT_AUTHOR_NAME).toBeUndefined();
    expect(result.environment.GIT_COMMITTER_EMAIL).toBeUndefined();
    expect(
      result.gitCredentialBindings?.find((binding) => binding.provider === "gitlab")?.identity,
    ).toEqual({ name: "GitLab Bot", email: "gitlab-bot@example.com" });
    expect(
      result.gitCredentialBindings?.find((binding) => binding.provider === "azure_devops")
        ?.identity,
    ).toBeUndefined();
    expect(result.environment.GIT_ASKPASS).toBe("/workspace/.opengeni/askpass");
    expect(result.environment.OPENGENI_GIT_CREDENTIALS_DIR).toBe(
      "/tmp/opengeni-credentials/git-credentials",
    );
    expect(Object.values(result.environment)).not.toContain("gitlab-token");
    expect(Object.values(result.environment)).not.toContain("azure_devops-token");
  });

  test("mints distinct bindings for exact-path remotes that differ only by .git", async () => {
    const calls: GitCredentialsRequest[] = [];
    const result = await mintRunGitCredentials(
      provisionedSettings(),
      [
        {
          kind: "repository",
          uri: "https://dev.azure.com/acme/project/_git/repo",
          ref: "main",
          provider: "azure_devops",
          credentialBindingId: "azure-one",
        },
        {
          kind: "repository",
          uri: "https://dev.azure.com/acme/project/_git/repo.git",
          ref: "main",
          provider: "azure_devops",
          credentialBindingId: "azure-two",
        },
      ],
      {
        scope,
        authority,
        gitCredentials: async (input) => {
          calls.push(input);
          return {
            token: `token-${input.credentialBindingId}`,
            workspaceId: input.workspaceId,
            provider: input.provider,
            credentialBindingId: input.credentialBindingId,
            providerHost: input.providerHost,
          };
        },
      },
    );

    expect(calls.map((call) => call.credentialBindingId)).toEqual(["azure-one", "azure-two"]);
    expect(result?.bindings.map((binding) => binding.credentialBindingId)).toEqual([
      "azure-one",
      "azure-two",
    ]);
  });

  test("accepts an exact HTTPS smart-Git broker without creating provider-token aliases", async () => {
    const resources: ResourceRef[] = [
      {
        kind: "repository",
        uri: "https://gitlab.com/acme/one.git",
        ref: "main",
        provider: "gitlab",
        credentialBindingId: "gitlab-primary",
      },
      {
        kind: "repository",
        uri: "https://gitlab.com/acme/two.git",
        ref: "main",
        provider: "gitlab",
        credentialBindingId: "gitlab-primary",
      },
    ];
    const result = await mintRunGitCredentials(provisionedSettings(), resources, {
      scope,
      authority,
      gitCredentials: async (input) => ({
        token: "short-lived-broker-bearer",
        workspaceId: input.workspaceId,
        credentialBindingId: input.credentialBindingId,
        provider: input.provider,
        providerHost: input.providerHost,
        transport: {
          kind: "http_broker",
          repositories: [
            {
              repositoryUri: "https://gitlab.com/acme/two.git",
              brokerUri: "https://broker.example.test/git/session/gitlab-primary/two.git",
            },
            {
              repositoryUri: "https://gitlab.com/acme/one.git",
              brokerUri: "https://broker.example.test/git/session/gitlab-primary/one.git",
            },
          ],
        },
      }),
    });

    expect(result?.gitTokens).toEqual({});
    expect(result?.bindings).toEqual([
      {
        credentialBindingId: "gitlab-primary",
        provider: "gitlab",
        providerBindingCount: 1,
        token: "short-lived-broker-bearer",
        transport: {
          kind: "http_broker",
          repositories: [
            {
              repositoryUri: "https://gitlab.com/acme/two.git",
              brokerUri: "https://broker.example.test/git/session/gitlab-primary/two.git",
            },
            {
              repositoryUri: "https://gitlab.com/acme/one.git",
              brokerUri: "https://broker.example.test/git/session/gitlab-primary/one.git",
            },
          ],
        },
      },
    ]);
  });

  test("rejects partial or credential-bearing Git HTTP broker routes", async () => {
    const resources: ResourceRef[] = [
      {
        kind: "repository",
        uri: "https://dev.azure.com/acme/project/_git/one",
        ref: "main",
        provider: "azure_devops",
        credentialBindingId: "azure-primary",
      },
      {
        kind: "repository",
        uri: "https://dev.azure.com/acme/project/_git/two",
        ref: "main",
        provider: "azure_devops",
        credentialBindingId: "azure-primary",
      },
    ];
    await expect(
      mintRunGitCredentials(provisionedSettings(), resources, {
        scope,
        authority,
        gitCredentials: async (input) => ({
          token: "must-not-reach-sandbox",
          workspaceId: input.workspaceId,
          credentialBindingId: input.credentialBindingId,
          provider: input.provider,
          providerHost: input.providerHost,
          transport: {
            kind: "http_broker",
            repositories: [
              {
                repositoryUri: "https://dev.azure.com/acme/project/_git/one",
                brokerUri: "https://broker.example.test/git/one",
              },
            ],
          },
        }),
      }),
    ).rejects.toThrow("incomplete Git HTTP broker route set");

    await expect(
      mintRunGitCredentials(provisionedSettings(), [resources[0]!], {
        scope,
        authority,
        gitCredentials: async (input) => ({
          token: "must-not-reach-sandbox",
          workspaceId: input.workspaceId,
          credentialBindingId: input.credentialBindingId,
          provider: input.provider,
          providerHost: input.providerHost,
          transport: {
            kind: "http_broker",
            repositories: [
              {
                repositoryUri: "https://dev.azure.com/acme/project/_git/one",
                brokerUri: "https://embedded-secret@broker.example.test/git/one",
              },
            ],
          },
        }),
      }),
    ).rejects.toThrow("unsafe Git HTTP broker URI");

    await expect(
      mintRunGitCredentials(provisionedSettings(), [resources[0]!], {
        scope,
        authority,
        gitCredentials: async (input) => ({
          token: "must-not-reach-sandbox",
          workspaceId: input.workspaceId,
          credentialBindingId: input.credentialBindingId,
          provider: input.provider,
          providerHost: input.providerHost,
          transport: { kind: "future_transport" } as never,
        }),
      }),
    ).rejects.toThrow("invalid Git credential transport");
  });

  test("renewal may rotate a broker bearer but cannot change its repository routes", () => {
    const initial = {
      credentialBindingId: "gitlab-primary",
      provider: "gitlab" as const,
      token: "one",
      transport: {
        kind: "http_broker" as const,
        repositories: [
          {
            repositoryUri: "https://gitlab.com/acme/one.git",
            brokerUri: "https://broker.example.test/git/one.git",
          },
        ],
      },
    };
    expect(() =>
      assertGitCredentialRenewalTransportUnchanged(initial, {
        ...initial,
        token: "two",
      }),
    ).not.toThrow();
    expect(() =>
      assertGitCredentialRenewalTransportUnchanged(initial, {
        ...initial,
        token: "two",
        transport: {
          kind: "http_broker",
          repositories: [
            {
              repositoryUri: "https://gitlab.com/acme/one.git",
              brokerUri: "https://broker.example.test/git/different.git",
            },
          ],
        },
      }),
    ).toThrow("changed Git HTTP broker routes");

    // A repository closed at the start or since doesn't count as a changed
    // route; an open one that changes still does.
    const route = (name: string, broker: string) => ({
      repositoryUri: `https://github.com/octocat/${name}`,
      brokerUri: `https://broker.example.test/git/${broker}`,
    });
    const binding = (
      repositories: ReturnType<typeof route>[],
      closed: ReturnType<typeof route>[],
    ) => ({
      credentialBindingId: "person",
      provider: "github" as const,
      token: "one",
      transport: { kind: "http_broker" as const, repositories: [...repositories, ...closed] },
      ...(closed.length > 0
        ? { closed: { repositoryUris: closed.map((entry) => entry.repositoryUri), message: "no" } }
        : {}),
    });
    const open = binding([route("one", "1"), route("two", "2")], []);
    const twoClosed = binding([route("one", "1")], [route("two", "closed")]);
    expect(() => assertGitCredentialRenewalTransportUnchanged(open, twoClosed)).not.toThrow();
    expect(() => assertGitCredentialRenewalTransportUnchanged(twoClosed, open)).not.toThrow();
    expect(() =>
      assertGitCredentialRenewalTransportUnchanged(
        twoClosed,
        binding([route("one", "other"), route("two", "2")], []),
      ),
    ).toThrow("changed Git HTTP broker routes");
  });

  test("fails closed before calling a host broker when immutable authority is missing", async () => {
    let brokerCalled = false;
    await expect(
      mintRunGitCredentials(
        provisionedSettings(),
        [
          {
            kind: "repository",
            uri: "https://gitlab.com/acme/private.git",
            ref: "main",
            provider: "gitlab",
            repositoryId: "gl-456",
            connectionId: "gitlab-connection",
          },
        ],
        {
          scope,
          gitCredentials: async (input) => {
            brokerCalled = true;
            return { token: "must-not-be-minted", workspaceId: input.workspaceId };
          },
        },
      ),
    ).rejects.toThrow("host git credential resolution requires immutable session turn authority");
    expect(brokerCalled).toBe(false);
  });

  test("mints multiple GitHub installations as strict independent bindings", async () => {
    const calls: GitCredentialsRequest[] = [];
    const resources: ResourceRef[] = [
      {
        kind: "repository",
        uri: "https://github.com/acme/one.git",
        ref: "main",
        provider: "github",
        githubInstallationId: 111,
        githubRepositoryId: 1,
      },
      {
        kind: "repository",
        uri: "https://github.com/acme/two.git",
        ref: "main",
        provider: "github",
        githubInstallationId: 222,
        githubRepositoryId: 2,
      },
    ];
    const result = await sandboxEnvironmentForRun(provisionedSettings(), resources, {
      scope,
      authority,
      authorizeGitHubTokenMint: async () => undefined,
      gitCredentials: async (input) => {
        calls.push(input);
        return {
          token: `token-${input.credentialBindingId}`,
          workspaceId: input.workspaceId,
          credentialBindingId: input.credentialBindingId,
          provider: input.provider,
          providerHost: input.providerHost,
        };
      },
    });

    expect(calls.map((call) => call.credentialBindingId)).toEqual([
      "github-installation:111",
      "github-installation:222",
    ]);
    expect(calls.every((call) => call.provider === "github")).toBe(true);
    expect(calls.every((call) => call.providerHost === "github.com")).toBe(true);
    expect(result.gitTokens).toBeUndefined();
    expect(result.gitToken).toBeUndefined();
    expect(result.gitCredentialBindings).toEqual([
      {
        credentialBindingId: "github-installation:111",
        provider: "github",
        token: "token-github-installation:111",
        providerBindingCount: 2,
      },
      {
        credentialBindingId: "github-installation:222",
        provider: "github",
        token: "token-github-installation:222",
        providerBindingCount: 2,
      },
    ]);
  });

  test("rejects a wrong binding echo before returning any credential seed", async () => {
    await expect(
      mintRunGitCredentials(
        provisionedSettings(),
        [
          {
            kind: "repository",
            uri: "https://gitlab.com/acme/one.git",
            ref: "main",
            provider: "gitlab",
            credentialBindingId: "gitlab-primary",
            access: "read",
          },
        ],
        {
          scope,
          authority,
          gitCredentials: async (input) => ({
            token: "wrong-token",
            workspaceId: input.workspaceId,
            credentialBindingId: "a-different-binding",
            provider: "gitlab",
            providerHost: "gitlab.com",
          }),
        },
      ),
    ).rejects.toThrow("wrong credential binding");
  });

  test("omits providerHost when one explicit binding spans multiple hosts", async () => {
    const calls: GitCredentialsRequest[] = [];
    await mintRunGitCredentials(
      provisionedSettings(),
      [
        {
          kind: "repository",
          uri: "https://gitlab.com/acme/one.git",
          ref: "main",
          provider: "gitlab",
          credentialBindingId: "shared-gitlab-connection",
        },
        {
          kind: "repository",
          uri: "https://git.company.example/acme/two.git",
          ref: "main",
          provider: "gitlab",
          credentialBindingId: "shared-gitlab-connection",
        },
      ],
      {
        scope,
        authority,
        gitCredentials: async (input) => {
          calls.push(input);
          return {
            token: "shared-token",
            workspaceId: input.workspaceId,
            credentialBindingId: input.credentialBindingId,
            provider: input.provider,
          };
        },
      },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.providerHost).toBeUndefined();
    expect(calls[0]?.repositoryRefs).toHaveLength(2);
  });

  test("deferred provisioning needs no identity request; the token mint carries the identity", async () => {
    const calls: GitCredentialsRequest[] = [];
    const resources: ResourceRef[] = [
      {
        kind: "repository",
        uri: "https://gitlab.com/acme/private.git",
        ref: "main",
        provider: "gitlab",
        repositoryId: "gl-456",
        connectionId: "gitlab-connection",
      },
    ];
    const gitCredentials = async (input: GitCredentialsRequest) => {
      calls.push(input);
      return {
        workspaceId: input.workspaceId,
        ...(input.purpose === "token" ? { token: "gl-token" } : {}),
        identity: { name: "Host Bot", email: "host-bot@example.com" },
      };
    };

    const deferred = await sandboxEnvironmentForRun(provisionedSettings(), resources, {
      deferGitHubToken: true,
      scope,
      authority,
      gitCredentials,
    });
    expect(deferred.environment.GIT_AUTHOR_NAME).toBeUndefined();
    expect(deferred.environment.GIT_ASKPASS).toBe("/workspace/.opengeni/askpass");
    const minted = await mintRunGitCredentials(provisionedSettings(), resources, {
      scope,
      authority,
      gitCredentials,
    });
    expect(minted?.bindings[0]?.identity).toEqual({
      name: "Host Bot",
      email: "host-bot@example.com",
    });

    expect(
      calls.map(({ purpose, ...requestAuthority }) => ({ purpose, requestAuthority })),
    ).toEqual([
      {
        purpose: "token",
        requestAuthority: {
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          ...authority,
          provider: "gitlab",
          installationId: 0,
          repositoryIds: [],
          repositoryRefs: [
            {
              provider: "gitlab",
              uri: "https://gitlab.com/acme/private.git",
              ref: "main",
              repositoryId: "gl-456",
              connectionId: "gitlab-connection",
            },
          ],
        },
      },
    ]);
  });

  test("targeted renewal mints only the requested same-provider binding and forwards access", async () => {
    const calls: GitCredentialsRequest[] = [];
    const resources: ResourceRef[] = [
      {
        kind: "repository",
        uri: "https://gitlab.com/acme/read.git",
        ref: "main",
        provider: "gitlab",
        credentialBindingId: "read-connection",
        access: "read",
      },
      {
        kind: "repository",
        uri: "https://gitlab.com/acme/write.git",
        ref: "main",
        provider: "gitlab",
        credentialBindingId: "write-connection",
        access: "write",
      },
    ];
    const binding = await mintRunGitCredentialBinding(
      provisionedSettings(),
      resources,
      "gitlab",
      "write-connection",
      {
        scope,
        authority,
        gitCredentials: async (input) => {
          calls.push(input);
          return {
            token: "write-token",
            workspaceId: input.workspaceId,
            credentialBindingId: input.credentialBindingId,
            provider: input.provider,
            providerHost: input.providerHost,
          };
        },
      },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.repositoryRefs).toEqual([
      {
        provider: "gitlab",
        credentialBindingId: "write-connection",
        access: "write",
        uri: "https://gitlab.com/acme/write.git",
        ref: "main",
      },
    ]);
    expect(binding).toEqual({
      credentialBindingId: "write-connection",
      provider: "gitlab",
      token: "write-token",
      providerBindingCount: 2,
    });
  });
});
