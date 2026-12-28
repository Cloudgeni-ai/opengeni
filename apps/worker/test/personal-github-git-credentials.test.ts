import { describe, expect, test } from "bun:test";
import { PersonalGitHubUnavailableError } from "@opengeni/core/git-credentials";
import { testSettings } from "@opengeni/testing/settings";
import {
  acceptedRequestedRepositories,
  buildPersonalGitHubGitCredentials,
  personalGitBrokerOrigin,
} from "../src/personal-github-git-credentials";

const BINDING = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const accepted = ["web", "api"].map((name, index) => ({
  repositoryId: String(101 + index),
  fullName: `acme/${name}`,
  canonicalUrl: `https://github.com/acme/${name}`,
  ref: "main",
  access: "write" as const,
  selectionGeneration: 1,
}));
const requested = (repository: (typeof accepted)[number]) => ({
  uri: repository.canonicalUrl,
  ref: repository.ref,
  access: repository.access,
  provider: "github" as const,
  credentialBindingId: BINDING,
  repositoryId: repository.repositoryId,
});

describe("the repositories a personal Git mint may name", () => {
  test("a repository removed from the chat leaves the others minting", () => {
    expect(acceptedRequestedRepositories([requested(accepted[1]!)], BINDING, accepted)).toEqual([
      accepted[1]!,
    ]);
    expect(acceptedRequestedRepositories(accepted.map(requested), BINDING, accepted)).toEqual(
      accepted,
    );
  });

  test("never more, other or repeated repositories than the turn accepted", () => {
    expect(() => acceptedRequestedRepositories([], BINDING, accepted)).toThrow(
      "does not match the accepted repository set",
    );
    expect(() =>
      acceptedRequestedRepositories(
        [requested(accepted[0]!), requested(accepted[0]!)],
        BINDING,
        accepted,
      ),
    ).toThrow("exceeds the accepted repository authority");
    expect(() =>
      acceptedRequestedRepositories(
        [{ ...requested(accepted[0]!), uri: "https://github.com/acme/other" }],
        BINDING,
        accepted,
      ),
    ).toThrow("exceeds the accepted repository authority");
    expect(() =>
      acceptedRequestedRepositories(
        [{ ...requested(accepted[0]!), access: "read" as const }],
        BINDING,
        accepted,
      ),
    ).toThrow("exceeds the accepted repository authority");
    expect(() =>
      acceptedRequestedRepositories(
        [...accepted.map(requested), requested(accepted[0]!)],
        BINDING,
        accepted,
      ),
    ).toThrow("exceeds the accepted repository authority");
  });

  test("a refusal names every repository the turn has no access to", () => {
    const other = { ...requested(accepted[0]!), uri: "https://github.com/acme/other" };
    const readOnly = { ...requested(accepted[0]!), access: "read" as const };
    let refused: unknown;
    try {
      acceptedRequestedRepositories([other, requested(accepted[1]!), readOnly], BINDING, accepted);
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(PersonalGitHubUnavailableError);
    expect((refused as PersonalGitHubUnavailableError).repositoryUris).toEqual([
      other.uri,
      readOnly.uri,
    ]);
  });
});

describe("personal GitHub Git credential consumer", () => {
  test("is absent by default and cannot affect the GitHub App lane", () => {
    expect(
      buildPersonalGitHubGitCredentials(
        {} as never,
        testSettings({
          githubPersonalOauthEnabled: false,
        }),
      ),
    ).toBeNull();
  });

  test("rejects an insecure remote broker origin when enabled", () => {
    expect(() =>
      buildPersonalGitHubGitCredentials(
        {} as never,
        testSettings({
          githubPersonalOauthEnabled: true,
          integrationsStateSecret: "broker-secret",
          environment: "production",
          sandboxBackend: "modal",
          publicBaseUrl: "http://api.internal.test",
        }),
      ),
    ).toThrow("personal GitHub Git broker configuration is unavailable");
  });

  test("uses the Docker host broker without exposing the provider token", () => {
    expect(
      buildPersonalGitHubGitCredentials(
        {} as never,
        testSettings({
          githubPersonalOauthEnabled: true,
          integrationsStateSecret: "broker-secret",
          environment: "production",
          sandboxBackend: "docker",
          apiPort: 3100,
          publicBaseUrl: "http://127.0.0.1:3100",
        }),
      ),
    ).toBeFunction();
  });

  test("translates a host loopback URL for Docker sandboxes and accepts service DNS", () => {
    const translated = new URL(
      personalGitBrokerOrigin(
        testSettings({
          environment: "production",
          sandboxBackend: "docker",
          opengeniMcpUrl: "http://127.0.0.1:3100/v1/workspaces/{workspaceId}/mcp",
        }),
      )!,
    );
    expect(translated.protocol).toBe("http:");
    expect(translated.port).toBe("3100");
    expect(["127.0.0.1", "localhost"]).not.toContain(translated.hostname);
    expect(
      personalGitBrokerOrigin(
        testSettings({
          environment: "production",
          sandboxBackend: "docker",
          opengeniMcpUrl: "http://api:8000/v1/workspaces/{workspaceId}/mcp",
        }),
      ),
    ).toBe("http://api:8000");
    // The launcher's Linux Docker sandbox route on the Compose network gateway.
    expect(
      personalGitBrokerOrigin(
        testSettings({
          environment: "local",
          sandboxBackend: "docker",
          opengeniMcpUrl: "http://172.18.0.1:8000/v1/workspaces/{workspaceId}/mcp",
        }),
      ),
    ).toBe("http://172.18.0.1:8000");
    // Outside local development, a plaintext IP address that is not the Docker
    // bridge gateway never receives the broker bearer, private or public.
    for (const host of ["10.250.0.1", "203.0.113.10"]) {
      expect(
        personalGitBrokerOrigin(
          testSettings({
            environment: "development",
            sandboxBackend: "docker",
            opengeniMcpUrl: `http://${host}:8000/v1/workspaces/{workspaceId}/mcp`,
          }),
        ),
      ).toBeNull();
    }
  });
});
