// Every chat of an agent opens the agent's repositories (docs/agents.md,
// "Repositories"): session create adds them, in the same transaction, only
// while the workspace's GitHub allowlist offers them.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  bindAuthorizedGitHubInstallationRepositories,
  bootstrapWorkspace,
  createAgent,
  createDb,
  createSession,
  type DbClient,
  updateAgent,
} from "../src";
import { agentRepositoryResource } from "../src/agent-session-repositories";

let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("agent-repositories-postgres");
  if (!shared) throw new Error("Real PostgreSQL is required");
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

const repository = (id: number, fullName: string, installationId: number) => ({
  fullName,
  githubRepositoryId: id,
  githubInstallationId: installationId,
  defaultBranch: "main",
});

describe("an agent's repositories in its chats", () => {
  test("a chat with the agent opens every repository GitHub still shares", async () => {
    const suffix = crypto.randomUUID();
    const subjectId = `user:${suffix}`;
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: suffix,
      accountName: "Agent repositories",
      workspaceExternalSource: "test",
      workspaceExternalId: suffix,
      workspaceName: "Agent repositories",
      subjectId,
    });
    const grant = access.workspaceGrants[0]!;
    const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
    const installationId = 800_000 + Math.floor(Math.random() * 100_000);
    const checkedAt = new Date();
    await bindAuthorizedGitHubInstallationRepositories(client.db, {
      ...scope,
      installationId,
      githubAccountId: 9001,
      accountLogin: "acme",
      accountType: "User",
      linkedBySubjectId: subjectId,
      githubActorId: 9001,
      githubActorLogin: "acme",
      authorityKind: "personal_owner",
      authorityCheckedAt: checkedAt,
      authorityExpiresAt: new Date(checkedAt.getTime() + 10 * 60_000),
      authorityNonce: `authority-${suffix}`,
      repositoryIds: [11, 12],
      eventRouteSecret: null,
    });
    const api = repository(11, "acme/api", installationId);
    const web = repository(12, "acme/web", installationId);
    // No longer shared with Opengeni, and shared only through another installation.
    const gone = repository(13, "acme/gone", installationId);
    const elsewhere = repository(11, "acme/api", installationId + 1);
    const { agent } = await createAgent(client.db, scope, {
      visibility: "workspace",
      ownerSubjectId: null,
      name: "CVE scanner",
      description: "",
      avatar: null,
      instructions: "",
      firstMessage: "",
      memoryEnabled: false,
      origin: "app",
      sourceSessionId: null,
      createdBySubjectId: subjectId,
      maxPerWorkspace: 500,
      repositories: [api, gone, web, elsewhere],
    });
    expect(agent.repositories).toEqual([api, gone, web, elsewhere]);
    const chat = {
      ...scope,
      metadata: {},
      subjectId,
      visibility: "workspace_shared" as const,
      model: "scripted-model",
      reasoningEffort: "low" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none" as const,
      initialMessage: "",
      createdBy: { kind: "subject" as const, subjectId },
    };
    const withAgent = await createSession(client.db, {
      ...chat,
      resources: [],
      agent: { id: agent.id },
    });
    expect(withAgent.resources).toEqual([
      agentRepositoryResource(api),
      agentRepositoryResource(web),
    ]);
    // A repository the chat already has keeps its own branch and comes first.
    const own = { ...agentRepositoryResource(web), ref: "fix", optional: false };
    const withOwn = await createSession(client.db, {
      ...chat,
      resources: [own],
      agent: { id: agent.id },
    });
    expect(withOwn.resources).toEqual([own, agentRepositoryResource(api)]);
    // A chat without the agent gets nothing.
    const plain = await createSession(client.db, { ...chat, resources: [] });
    expect(plain.resources).toEqual([]);
    // Turned off, it stays on the agent and a new chat doesn't open it; back
    // on, the next chat does again.
    const toggled = async (webOn: boolean, expectedVersion: number) => {
      const outcome = await updateAgent(client.db, scope, {
        agentId: agent.id,
        expectedVersion,
        actorSubjectId: subjectId,
        patch: { repositories: [api, webOn ? web : { ...web, enabled: false }] },
      });
      if (outcome.kind !== "updated") throw new Error(`update: ${outcome.kind}`);
      return outcome.agent;
    };
    const off = await toggled(false, agent.version);
    expect(off.repositories).toEqual([api, { ...web, enabled: false }]);
    const whileOff = await createSession(client.db, {
      ...chat,
      resources: [],
      agent: { id: agent.id },
    });
    expect(whileOff.resources).toEqual([agentRepositoryResource(api)]);
    await toggled(true, off.version);
    const backOn = await createSession(client.db, {
      ...chat,
      resources: [],
      agent: { id: agent.id },
    });
    expect(backOn.resources).toEqual([agentRepositoryResource(api), agentRepositoryResource(web)]);
  }, 120_000);
});
