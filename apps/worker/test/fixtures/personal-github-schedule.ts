import { CreateScheduledTaskRequest, type AccessGrant } from "@opengeni/contracts";
import { PERSONAL_GITHUB_CONNECTION_SURFACE_ID } from "@opengeni/contracts/personal-github";
import { createValidatedScheduledTask } from "@opengeni/core";
import {
  getPersonalGitHubRepositorySelectionState,
  persistProviderOAuthConnection,
  replacePersonalGitHubRepositorySelections,
  type Database,
} from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import type postgres from "postgres";

/**
 * A schedule of an active member that uses their own GitHub account: for one
 * repository, or pinned to the account with All my repositories.
 */
export async function personalGitHubSchedule(
  admin: postgres.Sql,
  db: Database,
  uses: "a repository" | "all repositories" = "a repository",
) {
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('personal GitHub schedule') returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'Team') returning id`;
  const accountId = account!.id;
  const workspaceId = workspace!.id;
  const subjectId = `user:${crypto.randomUUID()}`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspaceId}, ${accountId})`;
  const [personal] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${accountId}, 'Personal') returning id`;
  await admin`insert into organization_memberships
      (account_id, subject_id, status, personal_workspace_id)
    values (${accountId}, ${subjectId}, 'active', ${personal!.id})`;
  await admin`insert into workspace_memberships
      (account_id, workspace_id, subject_id, permissions)
    values (${accountId}, ${workspaceId}, ${subjectId}, '["workspace:admin"]'::jsonb)`;

  const credentialBindingId = crypto.randomUUID();
  const now = new Date().toISOString();
  const connection = await persistProviderOAuthConnection(db, {
    accountId,
    workspaceId,
    subjectId,
    visibleToSubjectId: subjectId,
    providerDomain: "github.com",
    kind: "oauth2",
    status: "active",
    credentialEncrypted: "synthetic-credential-never-resolved",
    grantedScopes: ["repo"],
    expiresAt: null,
    metadata: {
      credentialRole: "opengeni_github_personal",
      providerFamily: "github",
      providerPrincipalId: "123456789",
      githubUserId: "123456789",
      githubLogin: "person",
      oauthEnvironment: "test",
      oauthClientMarker: "a".repeat(32),
      credentialBindingId,
      connectedAt: now,
      lastVerifiedAt: now,
    },
    createdBySubjectId: subjectId,
    updatedBySubjectId: subjectId,
    credentialRole: "opengeni_github_personal",
    providerFamily: "github",
    providerPrincipalId: "123456789",
    requireLiveUserAuthority: true,
    requiredLiveUserPermission: "connections:write",
    exclusiveProviderPrincipalPerOwner: true,
  });
  if (!connection) throw new Error("the personal connection was not created");
  const repository = {
    repositoryId: "10001",
    fullName: "person/repository",
    canonicalUrl: "https://github.com/person/repository",
    defaultBranch: "main",
    visibility: "private" as const,
    private: true,
    archived: false,
    disabled: false,
    permissions: { pull: true, push: false, admin: false, maintain: false, triage: false },
    selectedAccess: "read" as const,
    lastVerifiedAt: now,
  };
  /** The repositories the person lets Opengeni use. */
  const choose = async (repositories: (typeof repository)[], all: "read" | null = null) => {
    const scope = {
      accountId,
      originWorkspaceId: workspaceId,
      subjectId,
      connectionId: connection.id,
    };
    const current = await getPersonalGitHubRepositorySelectionState(db, scope);
    if (!current) throw new Error("the repository selection is missing");
    await replacePersonalGitHubRepositorySelections(db, {
      ...scope,
      expectedConnectionAuthorityGeneration: current.connectionAuthorityGeneration,
      expectedSelectionGeneration: current.selectionGeneration,
      idempotencyKey: crypto.randomUUID(),
      repositories,
      allRepositoriesAccess: all,
    });
  };
  const pinned = uses === "all repositories";
  await (pinned ? choose([], "read") : choose([repository]));

  const settings = testSettings({
    sandboxBackend: "none",
    githubPersonalOauthEnabled: true,
    githubPersonalAllRepositoriesEnabled: pinned,
    environmentsEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
  });
  const task = await createValidatedScheduledTask({
    settings,
    db,
    objectStorage: null,
    grant: {
      accountId,
      workspaceId,
      subjectId,
      principalKind: "human_session",
      permissions: ["workspace:admin"],
    } as AccessGrant,
    toolsProvided: true,
    payload: CreateScheduledTaskRequest.parse({
      name: "Review the repository",
      schedule: { type: "calendar", hour: 7, minute: 0, timeZone: "UTC" },
      runMode: "new_session_per_run",
      ...(pinned
        ? {
            pinnedAccounts: [
              {
                serverId: PERSONAL_GITHUB_CONNECTION_SURFACE_ID,
                connectionId: connection.id,
              },
            ],
          }
        : {}),
      agentConfig: {
        prompt: "Review the repository",
        tools: [],
        resources: pinned
          ? []
          : [
              {
                kind: "repository",
                uri: repository.canonicalUrl,
                ref: "main",
                provider: "github",
                connectionType: "github_personal",
                credentialBindingId,
                repositoryId: repository.repositoryId,
                access: "read",
              },
            ],
      },
    }),
  });
  return {
    accountId,
    workspaceId,
    subjectId,
    connection,
    settings,
    task,
    chooseNoRepositories: async () => await choose([]),
  };
}
