import { expect, mock, test } from "bun:test";
import { HTTPException } from "hono/http-exception";

// The workspace's GitHub App shares repository 2 through installation 9, but
// no longer repository 1.
const actualDb = await import("@opengeni/db");
let repositories: unknown[] = [];
mock.module("@opengeni/db", () => ({
  ...actualDb,
  getAgent: async () => ({ templateKey: "dependency-updater", repositories }),
  listAllowedGitHubRepositoryIdsForWorkspace: async (
    _db: unknown,
    _workspaceId: string,
    installationId: number,
    ids: number[],
  ) => (installationId === 9 ? ids.filter((id) => id === 2) : []),
}));
const { agentRepositoriesStillShared, requireAgentTriggerReady } =
  await import("../src/domain/ready-made-setup-readiness");

const repository = (id: number, installation = 9) => ({
  fullName: `acme/repo-${id}`,
  githubRepositoryId: id,
  githubInstallationId: installation,
  defaultBranch: "main",
});
const grant = { accountId: "acc", workspaceId: "ws", subjectId: "s" } as never;
const deps = { db: {} as never, settings: {} as never };

test("an agent's repository counts only while the workspace's GitHub App still shares it", async () => {
  expect(
    await agentRepositoriesStillShared({} as never, "ws", [
      repository(1),
      repository(2),
      repository(2, 8),
    ]),
  ).toEqual([repository(2)]);
});

test("a required repository the App no longer shares doesn't let a trigger turn on", async () => {
  repositories = [repository(1)];
  const refused = await requireAgentTriggerReady(deps, grant, "agent-1", {
    repositoryOnly: true,
  }).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(HTTPException);
  expect((refused as HTTPException).status).toBe(409);
  // It says why: its repository is there, but no longer shared.
  expect((refused as HTTPException).message).toContain("no longer shares");
  // Another way to a repository still counts.
  await expect(
    requireAgentTriggerReady(deps, grant, "agent-1", {
      ownRepository: async () => true,
      repositoryOnly: true,
    }),
  ).resolves.toBeUndefined();
  // One it still shares is enough.
  repositories = [repository(1), repository(2)];
  await expect(
    requireAgentTriggerReady(deps, grant, "agent-1", { repositoryOnly: true }),
  ).resolves.toBeUndefined();
});

test("a repository someone removed from the chat its runs reuse doesn't count", async () => {
  repositories = [repository(2)];
  const removedFromChat = async () => [
    {
      resource: {
        kind: "repository" as const,
        uri: "https://github.com/acme/repo-2.git",
        ref: "main",
        githubRepositoryId: 2,
      },
      removedAt: "2026-12-10T12:00:00.000Z",
    },
  ];
  const refused = await requireAgentTriggerReady(deps, grant, "agent-1", {
    repositoryOnly: true,
    chatRemovedRepositories: removedFromChat as never,
  }).catch((error: unknown) => error);
  expect((refused as HTTPException).status).toBe(409);
  // A repository already in that chat still counts.
  await expect(
    requireAgentTriggerReady(deps, grant, "agent-1", {
      repositoryOnly: true,
      chatRemovedRepositories: removedFromChat as never,
      ownRepository: async () => true,
    }),
  ).resolves.toBeUndefined();
  // Nothing removed from it: the agent's repository counts.
  await expect(
    requireAgentTriggerReady(deps, grant, "agent-1", {
      repositoryOnly: true,
      chatRemovedRepositories: async () => [],
    }),
  ).resolves.toBeUndefined();
});
