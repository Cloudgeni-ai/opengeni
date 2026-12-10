// An agent asks to attach a workspace GitHub App repository to its own chat
// with `github_repository_attach`. A person approves each call in the chat;
// the API attaches only a call a person approved for exactly that repository
// and branch, that this attempt is running, from the workspace App catalog.

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AccessGrant, FirstPartyMcpToolName, Permission } from "@opengeni/contracts";
import { rebindSessionGitHubRepositoryInstallation, type ApiRouteDeps } from "@opengeni/core";
import {
  beginConnectorActionExecution,
  bindAuthorizedGitHubInstallationRepositories,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  deleteWorkspace,
  listSessionEvents,
  prepareConnectorActionApproval,
  requireSession,
  submitHumanPromptInTransaction,
  withWorkspaceSubjectSessionActivityRls,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { buildOpenGeniMcpServer } from "../src/mcp/server";

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: SharedTestDatabase | null = null;
let client: DbClient;
let workspace: Awaited<ReturnType<typeof bootstrapWorkspace>>["workspaceGrants"][number];

setDefaultTimeout(120_000);

const TOOLS: FirstPartyMcpToolName[] = ["github_repositories_list", "github_repository_attach"];

function githubRepository(
  id: number,
  name: string,
  extra: { archived?: boolean; sizeKb?: number; installationId?: number } = {},
) {
  return {
    id,
    installationId: 71,
    fullName: `example-owner/${name}`,
    name,
    private: true,
    htmlUrl: `https://github.com/example-owner/${name}`,
    cloneUrl: `https://github.com/example-owner/${name}.git`,
    defaultBranch: "main",
    accountLogin: "example-owner",
    accountType: "User",
    ...extra,
  };
}

function deps(): ApiRouteDeps {
  return {
    settings: testSettings(),
    db: client.db,
    bus: new MemoryEventBus(),
    githubAppApi: {
      getInstallation: async ({ installationId }: { installationId: number }) => ({
        installationId,
        accountId: 7100,
        accountLogin: "example-owner",
        accountType: "User",
        suspended: false,
      }),
      listRepositories: async () => [
        githubRepository(42, "project", { sizeKb: 120 }),
        githubRepository(43, "service"),
        githubRepository(46, "retired", { archived: true, sizeKb: 90 }),
        githubRepository(47, "blank", { sizeKb: 0 }),
        // Pushed to, but GitHub has not computed its size yet.
        githubRepository(48, "fresh", { sizeKb: 0 }),
        // GitHub fails to list its branches.
        githubRepository(49, "unlisted", { sizeKb: 0 }),
        // Visible to the App through an installation this workspace never bound.
        githubRepository(99, "unbound", { installationId: 72 }),
      ],
      // A repository nobody pushed to has no branch; size says nothing.
      listRepositoryBranches: async ({
        installationId,
        repositoryId,
        page,
      }: {
        installationId: number;
        repositoryId: number;
        page: number;
      }) => {
        if (repositoryId === 49) throw new Error("GitHub is unavailable");
        return {
          installationId,
          repositoryId,
          defaultBranch: "main",
          branches: repositoryId === 47 ? [] : ["main"],
          nextPage: repositoryId === 47 ? null : page + 1,
        };
      },
    },
  } as unknown as ApiRouteDeps;
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("session-repository-attach");
  if (!shared) {
    if (requireRealDatabase) throw new Error("PostgreSQL test database unavailable");
    console.warn("[session-repository-attach] PostgreSQL unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl, { max: 4 });
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "repository-attach-test",
    accountExternalId: `account-${suffix}`,
    accountName: "Repository attach test",
    workspaceExternalSource: "repository-attach-test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Repository attach test",
    subjectId: `user:${suffix}`,
  });
  workspace = access.workspaceGrants[0]!;
  const checkedAt = new Date();
  await bindAuthorizedGitHubInstallationRepositories(client.db, {
    accountId: workspace.accountId,
    workspaceId: workspace.workspaceId,
    installationId: 71,
    githubAccountId: 7100,
    accountLogin: "example-owner",
    accountType: "User",
    linkedBySubjectId: workspace.subjectId,
    githubActorId: 7100,
    githubActorLogin: "example-owner",
    authorityKind: "personal_owner",
    authorityCheckedAt: checkedAt,
    authorityExpiresAt: new Date(checkedAt.getTime() + 600000),
    authorityNonce: crypto.randomUUID(),
    repositoryIds: [42, 43, 46, 47, 48, 49],
    eventRouteSecret: null,
  });
}, 180_000);

afterAll(async () => {
  if (client && workspace) await deleteWorkspace(client.db, workspace.workspaceId);
  await client?.close();
  await shared?.release();
}, 60_000);

/** A person's chat with one claimed turn, as the worker runs it. */
async function claimedTurn(resources: Parameters<typeof createSession>[1]["resources"] = []) {
  const db = client.db;
  const subjectId = workspace.subjectId;
  const session = await createSession(db, {
    accountId: workspace.accountId,
    workspaceId: workspace.workspaceId,
    initialMessage: "repository attach fixture",
    resources,
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
    createdBy: { kind: "subject", subjectId },
    firstPartyMcpTools: TOOLS,
  });
  await withWorkspaceSubjectSessionActivityRls(db, workspace.workspaceId, subjectId, (scoped) =>
    scoped.transaction((tx) =>
      submitHumanPromptInTransaction(tx as unknown as typeof scoped, {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        sessionId: session.id,
        subjectId,
        actor: { type: "human", subjectId },
        operationKey: `send-${crypto.randomUUID()}`,
        delivery: "send",
        text: "check the service too",
        resources: [],
        reasoningEffortFallback: "low",
        source: "user",
      }),
    ),
  );
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(db, workspace.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error(`claim failed: ${claim.reason}`);
  return {
    accountId: workspace.accountId,
    workspaceId: workspace.workspaceId,
    sessionId: session.id,
    turnId: claim.turn.id,
    attemptId,
    executionGeneration: claim.turn.executionGeneration,
    initiator: claim.turn.initiator,
  };
}

type Turn = Awaited<ReturnType<typeof claimedTurn>>;

function attachCall(approvalId: string, args: { repository: string; ref?: string }) {
  return {
    approvalId,
    connectionId: `session-mcp:opengeni:${"0".repeat(64)}`,
    serverId: "opengeni",
    toolName: "github_repository_attach",
    arguments: args,
    approvalMode: "session_mcp" as const,
    defaultDecision: "ask" as const,
    reviewContext: { kind: "generic" as const, title: `Attach ${args.repository} to this chat` },
  };
}

/** The worker's path for one call: the card, a decision, then execution. */
async function decideAndBegin(
  turn: Turn,
  approvalId: string,
  args: { repository: string; ref?: string },
  by: "human" | "api" | "agent_attempt" = "human",
) {
  const call = attachCall(approvalId, args);
  expect(await prepareConnectorActionApproval(client.db, turn, call)).toMatchObject({
    decision: "ask",
    approvalStatus: "pending",
  });
  const [event] = await shared!.admin<{ id: string }[]>`
    select id from session_events where session_id = ${turn.sessionId}
    order by sequence desc limit 1`;
  await shared!.admin`
    update connector_action_requests
    set status = 'approved', decision = 'approve', decision_by_subject_id = ${workspace.subjectId},
      decision_by_kind = ${by}, decision_by_signed_in_person = ${by === "human"},
      decision_event_id = ${event!.id}, decided_at = now(), updated_at = now()
    where workspace_id = ${turn.workspaceId} and turn_id = ${turn.turnId}
      and approval_id = ${approvalId}`;
  expect(await beginConnectorActionExecution(client.db, turn, call)).toMatchObject({
    allowed: true,
  });
}

async function withMcp<T>(
  turn: Turn | null,
  permissions: Permission[],
  run: (mcp: Client) => Promise<T>,
): Promise<T> {
  const grant: AccessGrant = {
    accountId: workspace.accountId,
    workspaceId: workspace.workspaceId,
    subjectId: "worker:first-party-mcp",
    permissions,
    ...(turn
      ? {
          principalKind: "agent_attempt" as const,
          metadata: {
            sessionId: turn.sessionId,
            turnId: turn.turnId,
            attemptId: turn.attemptId,
            executionGeneration: turn.executionGeneration,
            firstPartyMcpTools: TOOLS,
          },
        }
      : {}),
  };
  const server = buildOpenGeniMcpServer(deps(), grant);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "repository-attach-test", version: "1" });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  try {
    return await run(mcp);
  } finally {
    await mcp.close();
    await server.close();
  }
}

function resultText(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const item = (result.content as Array<{ type: string; text?: string }>).find(
    (entry) => entry.type === "text",
  );
  return item?.text ?? "";
}

async function sessionResources(turn: Turn) {
  return (await requireSession(client.db, turn.workspaceId, turn.sessionId)).resources;
}

describe("github_repository_attach (real PostgreSQL)", () => {
  test("is offered only to a chat's own signed attempt with github:use", async () => {
    if (!shared) return;
    const turn = await claimedTurn();
    const names = async (t: Turn | null, permissions: Permission[]) =>
      await withMcp(t, permissions, async (mcp) =>
        (await mcp.listTools()).tools.map((tool) => tool.name),
      );
    const offered = await names(turn, ["github:use", "sessions:read"]);
    expect(offered).toContain("github_repository_attach");
    expect(offered).toContain("github_repositories_list");
    expect(await names(turn, ["sessions:read"])).not.toContain("github_repository_attach");
    // A sessionless grant (an operator or API key) has no chat of its own.
    expect(await names(null, ["github:use", "sessions:read"])).not.toContain(
      "github_repository_attach",
    );
  });

  test("attaches nothing without a person's approval of exactly that call", async () => {
    if (!shared) return;
    const turn = await claimedTurn();
    await withMcp(turn, ["github:use"], async (mcp) => {
      const call = () =>
        mcp.callTool({
          name: "github_repository_attach",
          arguments: { repository: "example-owner/service" },
        });
      // Never asked.
      let result = await call();
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain("needs a person's approval");
      // An agent (such as a parent answering for its worker) approved it.
      await decideAndBegin(
        turn,
        "by-agent",
        { repository: "example-owner/service" },
        "agent_attempt",
      );
      result = await call();
      expect(result.isError).toBe(true);
      // A person approved another repository, or another branch.
      await decideAndBegin(turn, "other-repo", { repository: "example-owner/project" });
      await decideAndBegin(turn, "other-ref", {
        repository: "example-owner/service",
        ref: "release",
      });
      result = await call();
      expect(result.isError).toBe(true);
      expect(resultText(result)).toContain("needs a person's approval");
    });
    expect(await sessionResources(turn)).toEqual([]);
    // Another attempt never borrows this attempt's approval.
    await decideAndBegin(turn, "approved", { repository: "example-owner/service" });
    await withMcp({ ...turn, attemptId: crypto.randomUUID() }, ["github:use"], async (mcp) => {
      const result = await mcp.callTool({
        name: "github_repository_attach",
        arguments: { repository: "example-owner/service" },
      });
      expect(result.isError).toBe(true);
    });
    expect(await sessionResources(turn)).toEqual([]);
  });

  test("an approved call attaches the catalog repository on its default branch, once", async () => {
    if (!shared) return;
    const turn = await claimedTurn();
    await decideAndBegin(turn, "service", { repository: "Example-Owner/Service" });
    await withMcp(turn, ["github:use"], async (mcp) => {
      const result = await mcp.callTool({
        name: "github_repository_attach",
        arguments: { repository: "Example-Owner/Service" },
      });
      expect(result.isError, resultText(result)).not.toBe(true);
      expect(JSON.parse(resultText(result))).toEqual({
        status: "attached",
        repository: "example-owner/service",
        ref: "main",
        mountPath: "repos/github.com/example-owner/service",
        reattached: false,
        message:
          "Attached example-owner/service (branch main). It is one of this chat's repositories from the next turn; a managed sandbox clones it at repos/github.com/example-owner/service.",
      });
      // The same approval again changes nothing.
      const again = await mcp.callTool({
        name: "github_repository_attach",
        arguments: { repository: "Example-Owner/Service" },
      });
      expect(JSON.parse(resultText(again))).toMatchObject({ status: "already_attached" });
    });
    expect(await sessionResources(turn)).toEqual([
      {
        kind: "repository",
        uri: "https://github.com/example-owner/service.git",
        ref: "main",
        mountPath: "repos/github.com/example-owner/service",
        provider: "github",
        githubInstallationId: 71,
        githubRepositoryId: 43,
        optional: true,
      },
    ]);
    const added = (await listSessionEvents(client.db, turn.workspaceId, turn.sessionId)).filter(
      (event) => event.type === "session.resources.added",
    );
    expect(added).toHaveLength(1);
    expect(added[0]!.payload).toEqual({
      resources: [expect.objectContaining({ githubRepositoryId: 43 })],
    });
  });

  test("approval attaches a repository a person removed earlier, on the asked branch", async () => {
    if (!shared) return;
    const turn = await claimedTurn();
    await shared!.admin`
      update sessions set removed_repositories = ${shared!.admin.json([
        {
          id: crypto.randomUUID(),
          resource: {
            kind: "repository",
            uri: "https://github.com/example-owner/project.git",
            ref: "main",
            provider: "github",
            githubInstallationId: 71,
            githubRepositoryId: 42,
          },
          removedAt: new Date().toISOString(),
          sandboxCleanupPending: false,
        },
      ])}::jsonb
      where id = ${turn.sessionId}`;
    await decideAndBegin(turn, "project", {
      repository: "https://github.com/example-owner/project",
      ref: "feature",
    });
    await withMcp(turn, ["github:use"], async (mcp) => {
      const result = await mcp.callTool({
        name: "github_repository_attach",
        arguments: { repository: "https://github.com/example-owner/project", ref: "feature" },
      });
      expect(JSON.parse(resultText(result))).toMatchObject({
        status: "attached",
        ref: "feature",
        reattached: true,
      });
    });
    const session = await requireSession(client.db, turn.workspaceId, turn.sessionId);
    expect(session.resources).toEqual([
      expect.objectContaining({ githubRepositoryId: 42, ref: "feature", optional: true }),
    ]);
    expect(session.removedRepositories ?? []).toEqual([]);
  });

  test("a repository the App lost does not block another attach; one already attached names its branch", async () => {
    if (!shared) return;
    const turn = await claimedTurn([
      // The App no longer offers this one to the workspace.
      {
        kind: "repository",
        uri: "https://github.com/example-owner/gone.git",
        ref: "main",
        provider: "github",
        githubInstallationId: 99,
        githubRepositoryId: 999,
        optional: true,
      },
      {
        kind: "repository",
        uri: "https://github.com/example-owner/service.git",
        ref: "release",
        provider: "github",
        githubInstallationId: 71,
        githubRepositoryId: 43,
        optional: true,
      },
    ]);
    await decideAndBegin(turn, "project", { repository: "example-owner/project" });
    await decideAndBegin(turn, "service", { repository: "example-owner/service" });
    await withMcp(turn, ["github:use"], async (mcp) => {
      const project = await mcp.callTool({
        name: "github_repository_attach",
        arguments: { repository: "example-owner/project" },
      });
      expect(project.isError, resultText(project)).not.toBe(true);
      expect(JSON.parse(resultText(project))).toMatchObject({ status: "attached", ref: "main" });
      const service = await mcp.callTool({
        name: "github_repository_attach",
        arguments: { repository: "example-owner/service" },
      });
      expect(JSON.parse(resultText(service))).toEqual({
        status: "already_attached",
        repository: "example-owner/service",
        ref: "release",
        mountPath: "repos/github.com/example-owner/service",
        reattached: false,
        message: "example-owner/service is already attached to this chat, on branch release.",
      });
    });
    expect(
      (await sessionResources(turn)).map((resource) =>
        resource.kind === "repository" ? resource.uri : resource.kind,
      ),
    ).toEqual([
      "https://github.com/example-owner/gone.git",
      "https://github.com/example-owner/service.git",
      "https://github.com/example-owner/project.git",
    ]);
  });

  test("a pushed repository attaches although GitHub still reports size 0", async () => {
    if (!shared) return;
    const turn = await claimedTurn();
    await decideAndBegin(turn, "fresh", { repository: "example-owner/fresh" });
    await decideAndBegin(turn, "unlisted", { repository: "example-owner/unlisted" });
    await withMcp(turn, ["github:use"], async (mcp) => {
      for (const repository of ["example-owner/fresh", "example-owner/unlisted"]) {
        const result = await mcp.callTool({
          name: "github_repository_attach",
          arguments: { repository },
        });
        expect(result.isError, resultText(result)).not.toBe(true);
        expect(JSON.parse(resultText(result))).toMatchObject({
          status: "attached",
          repository,
          ref: "main",
        });
      }
    });
    expect(await sessionResources(turn)).toEqual([
      expect.objectContaining({ githubRepositoryId: 48, ref: "main", optional: true }),
      expect.objectContaining({ githubRepositoryId: 49, ref: "main", optional: true }),
    ]);
  });

  test("refuses repositories the workspace App does not offer, archived and empty ones", async () => {
    if (!shared) return;
    const turn = await claimedTurn();
    const cases: Array<[string, string]> = [
      ["example-owner/unbound", "is not offered by the workspace GitHub App"],
      ["someone-else/elsewhere", "is not offered by the workspace GitHub App"],
      ["example-owner/retired", "is archived"],
      ["example-owner/blank", "is empty"],
    ];
    for (const [index, [repository]] of cases.entries()) {
      await decideAndBegin(turn, `refused-${index}`, { repository });
    }
    await withMcp(turn, ["github:use"], async (mcp) => {
      for (const [repository, message] of cases) {
        const result = await mcp.callTool({
          name: "github_repository_attach",
          arguments: { repository },
        });
        expect(result.isError).toBe(true);
        expect(resultText(result)).toContain(message);
      }
    });
    expect(await sessionResources(turn)).toEqual([]);
  });

  test("a repository held under a revoked installation moves to the allowed one, in place", async () => {
    if (!shared) return;
    const held = {
      kind: "repository" as const,
      uri: "https://github.com/example-owner/service.git",
      ref: "release",
      provider: "github" as const,
      mountPath: "repos/github.com/example-owner/service",
      // The App's old installation, no longer bound to the workspace.
      githubInstallationId: 99,
      githubRepositoryId: 43,
      optional: true,
    };
    const turn = await claimedTurn([held]);
    const rebindDeps = { db: client.db, bus: new MemoryEventBus() };
    const input = {
      workspaceId: turn.workspaceId,
      sessionId: turn.sessionId,
      githubRepositoryId: 43,
      githubInstallationId: 71,
    };
    const rebound = await rebindSessionGitHubRepositoryInstallation(rebindDeps, input);
    expect(rebound.events).toHaveLength(1);
    expect(await sessionResources(turn)).toEqual([{ ...held, githubInstallationId: 71 }]);
    // Again: nothing to change.
    expect((await rebindSessionGitHubRepositoryInstallation(rebindDeps, input)).events).toEqual([]);
    // One still allowed under its installation is left alone.
    const allowed = await claimedTurn([{ ...held, githubInstallationId: 71 }]);
    expect(
      (
        await rebindSessionGitHubRepositoryInstallation(rebindDeps, {
          ...input,
          sessionId: allowed.sessionId,
          githubInstallationId: 72,
        })
      ).events,
    ).toEqual([]);
  });

  test("a legacy GitHub App binding (repositoryId, installationId) is moved too", async () => {
    if (!shared) return;
    const legacy = {
      kind: "repository" as const,
      uri: "https://github.com/example-owner/service.git",
      ref: "release",
      provider: "github" as const,
      mountPath: "repos/github.com/example-owner/service",
      repositoryId: "43",
      installationId: "99",
      credentialBindingId: "github-installation:99",
      optional: true,
    };
    const turn = await claimedTurn([legacy]);
    const rebound = await rebindSessionGitHubRepositoryInstallation(
      { db: client.db, bus: new MemoryEventBus() },
      {
        workspaceId: turn.workspaceId,
        sessionId: turn.sessionId,
        githubRepositoryId: 43,
        githubInstallationId: 71,
      },
    );
    expect(rebound.events).toHaveLength(1);
    const {
      repositoryId: _legacyId,
      installationId: _legacyInstallation,
      credentialBindingId: _binding,
      ...kept
    } = legacy;
    expect(await sessionResources(turn)).toEqual([
      { ...kept, githubRepositoryId: 43, githubInstallationId: 71 },
    ]);
  });
});
