import { expect, mock, test } from "bun:test";
import { HTTPException } from "hono/http-exception";
import { defaultRepositoryMountPath } from "@opengeni/contracts";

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
  // Chat "removed-2" had repository 2 removed; "holds-1" holds a repository.
  getSession: async (_db: unknown, _workspaceId: string, id: string) =>
    id === "removed-2"
      ? {
          resources: [],
          removedRepositories: [
            {
              resource: {
                kind: "repository",
                uri: "https://github.com/acme/repo-2.git",
                ref: "main",
                githubRepositoryId: 2,
              },
              removedAt: "2026-12-10T12:00:00.000Z",
            },
          ],
        }
      : id === "holds-1"
        ? { resources: [{ kind: "repository", uri: "https://github.com/acme/x.git" }] }
        : id === "file-at-2"
          ? {
              resources: [
                {
                  kind: "file",
                  fileId: "f-1",
                  mountPath: defaultRepositoryMountPath(
                    "https://github.com/acme/repo-2.git",
                    "github",
                  ),
                },
              ],
            }
          : { resources: [] },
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
const repository2Folder = defaultRepositoryMountPath(
  "https://github.com/acme/repo-2.git",
  "github",
);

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

test("repositories that are all off don't let a trigger turn on, and it says to turn one on", async () => {
  repositories = [{ ...repository(2), enabled: false }];
  const refused = await requireAgentTriggerReady(deps, grant, "agent-1", {
    repositoryOnly: true,
  }).catch((error: unknown) => error);
  expect((refused as HTTPException).status).toBe(409);
  expect((refused as HTTPException).message).toBe(
    "Its repositories are all off. Turn one on under Repositories first.",
  );
  // One on is enough.
  repositories = [
    { ...repository(2), enabled: true },
    { ...repository(1), enabled: false },
  ];
  await expect(
    requireAgentTriggerReady(deps, grant, "agent-1", { repositoryOnly: true }),
  ).resolves.toBeUndefined();
});

test("a repository someone removed from the chat its runs reuse doesn't count", async () => {
  repositories = [repository(2)];
  const removedFromChat = async () =>
    ({
      resources: [],
      removedRepositories: [
        {
          resource: {
            kind: "repository" as const,
            uri: "https://github.com/acme/repo-2.git",
            ref: "main",
            githubRepositoryId: 2,
          },
          removedAt: "2026-12-10T12:00:00.000Z",
        },
      ],
    }) as never;
  const refused = await requireAgentTriggerReady(deps, grant, "agent-1", {
    repositoryOnly: true,
    chat: removedFromChat,
  }).catch((error: unknown) => error);
  expect((refused as HTTPException).status).toBe(409);
  // It points to the chat, not to GitHub: reconnecting wouldn't bring it back.
  expect((refused as HTTPException).message).toContain("chat it posts into");
  expect((refused as HTTPException).message).not.toContain("no longer shares");
  // A repository already in that chat still counts.
  await expect(
    requireAgentTriggerReady(deps, grant, "agent-1", {
      repositoryOnly: true,
      chat: removedFromChat,
      ownRepository: async () => true,
    }),
  ).resolves.toBeUndefined();
  // Nothing removed from it: the agent's repository counts.
  await expect(
    requireAgentTriggerReady(deps, grant, "agent-1", {
      repositoryOnly: true,
      chat: async () => ({ resources: [], removedRepositories: [] }),
    }),
  ).resolves.toBeUndefined();
});

test("a repository whose folder another resource in the chat uses doesn't count", async () => {
  repositories = [repository(2)];
  const refused = await requireAgentTriggerReady(deps, grant, "agent-1", {
    repositoryOnly: true,
    chat: async () => ({
      resources: [{ kind: "file", fileId: "f-1", mountPath: repository2Folder }] as never,
    }),
  }).catch((error: unknown) => error);
  expect((refused as HTTPException).status).toBe(409);
  expect((refused as HTTPException).message).toContain("chat it posts into");
  // In a chat its runs make, the folder is taken by its own file.
  const ownFile = await requireAgentTriggerReady(deps, grant, "agent-1", {
    repositoryOnly: true,
    chat: async () => ({
      resources: [{ kind: "file", fileId: "f-1", mountPath: repository2Folder }] as never,
      newChat: true,
    }),
  }).catch((error: unknown) => error);
  expect((ownFile as HTTPException).status).toBe(409);
  expect((ownFile as HTTPException).message).toContain("Its own files take the folders");
  // The same file elsewhere leaves the folder free.
  await expect(
    requireAgentTriggerReady(deps, grant, "agent-1", {
      repositoryOnly: true,
      chat: async () => ({
        resources: [{ kind: "file", fileId: "f-1", mountPath: "notes" }] as never,
      }),
    }),
  ).resolves.toBeUndefined();
});

test("whether an automation's runs, as saved, have a repository: the chat they continue decides", async () => {
  const { automationRunsHaveRepository } =
    await import("../src/domain/scheduled-tasks/repository-sources");
  repositories = [repository(2)];
  const task = (more: Record<string, unknown>) =>
    ({
      workspaceId: "ws",
      runMode: "new_session_per_run",
      schedule: { type: "interval", everySeconds: 3600 },
      agentConfig: { agentId: "agent-1", resources: [] },
      events: null,
      targetSessionId: null,
      reusableSessionId: null,
      ...more,
    }) as never;
  // A new chat per run opens the agent's shared repository.
  expect(await automationRunsHaveRepository({} as never, grant, task({}))).toBe(true);
  // Unless its own file takes that repository's folder in the chat it makes.
  expect(
    await automationRunsHaveRepository(
      {} as never,
      grant,
      task({
        agentConfig: {
          agentId: "agent-1",
          resources: [{ kind: "file", fileId: "f-1", mountPath: repository2Folder }],
        },
      }),
    ),
  ).toBe(false);
  // A chat that removed it doesn't get it back.
  expect(
    await automationRunsHaveRepository(
      {} as never,
      grant,
      task({ runMode: "existing_session", targetSessionId: "removed-2" }),
    ),
  ).toBe(false);
  // Nor does a chat where another resource uses its folder.
  expect(
    await automationRunsHaveRepository(
      {} as never,
      grant,
      task({ runMode: "existing_session", targetSessionId: "file-at-2" }),
    ),
  ).toBe(false);
  // A reused chat that holds a repository has one, whatever was saved on the automation.
  expect(
    await automationRunsHaveRepository(
      {} as never,
      grant,
      task({ runMode: "reusable_session", reusableSessionId: "holds-1" }),
    ),
  ).toBe(true);
  // A saved repository doesn't count once its reusable chat exists without it.
  repositories = [];
  expect(
    await automationRunsHaveRepository(
      {} as never,
      grant,
      task({
        runMode: "reusable_session",
        reusableSessionId: "removed-2",
        agentConfig: {
          agentId: "agent-1",
          resources: [{ kind: "repository", uri: "https://github.com/acme/repo-2.git" }],
        },
      }),
    ),
  ).toBe(false);
});
