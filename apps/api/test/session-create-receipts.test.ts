import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Settings } from "@opengeni/config";
import type { AccessGrant, McpMutationReceiptType } from "@opengeni/contracts";
import {
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createChannel,
  getSession,
  createSession,
  ensureManagedAccessForUser,
  requireWorkspace,
  type DbClient,
} from "@opengeni/db";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { buildOpenGeniMcpServer } from "../src/mcp/server";
import {
  resolveSessionAgentConfigForCreate,
  createSessionForRequestWithOutcome,
  resolveTurnSurface,
  withSiteSessionOrigin,
} from "@opengeni/core";
import {
  resolveSiteSessionOrigin,
  withOptionalSiteCommandOrigin,
} from "../src/site-session-origin";

let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient;

class FakeWorkflowClient {
  wakeups: unknown[] = [];

  async wakeSessionWorkflow(input: unknown): Promise<void> {
    this.wakeups.push(input);
  }
}

async function freshGrant(): Promise<AccessGrant> {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "session-create-receipts",
    accountExternalId: `account-${suffix}`,
    accountName: "Session create receipt account",
    workspaceExternalSource: "session-create-receipts",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Session create receipt workspace",
    subjectId: `subject-${suffix}`,
  });
  return access.workspaceGrants[0]!;
}

function buildServer(
  grant: AccessGrant,
  workflow: FakeWorkflowClient,
  settings: Settings = testSettings({
    databaseUrl: shared!.appUrl,
    sandboxBackend: "none",
  }),
): unknown {
  return buildOpenGeniMcpServer(buildDeps(workflow, settings), grant);
}

function buildDeps(workflow: FakeWorkflowClient, settings: Settings): ApiRouteDeps {
  const noop = async () => undefined;
  return {
    settings,
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {
      signalUserMessage: noop,
      wakeSessionWorkflow: workflow.wakeSessionWorkflow.bind(workflow),
      requestSessionWorkflowWakeDispatch: noop,
      signalApprovalDecision: noop,
      signalSessionControl: noop,
      syncScheduledTask: noop,
      deleteScheduledTaskSchedule: noop,
      triggerScheduledTask: noop,
    } as unknown as SessionWorkflowClient,
    objectStorage: null,
    githubStateSecret: "test",
    documentIndexer: { indexDocument: noop },
    getDocumentServices: () => ({}) as never,
  } as unknown as ApiRouteDeps;
}

async function callMcpTool<T>(
  server: unknown,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const tool = (
    server as {
      _registeredTools?: Record<
        string,
        {
          handler: (args: Record<string, unknown>, extra: unknown) => Promise<unknown>;
        }
      >;
    }
  )._registeredTools?.[name];
  if (!tool) throw new Error(`MCP tool not registered: ${name}`);
  const result = await tool.handler(args, {});
  const text = (result as { content?: Array<{ text?: string }> }).content?.[0]?.text;
  if (!text) throw new Error(`MCP tool returned no text: ${name}`);
  return JSON.parse(text) as T;
}

async function durableCounts(workspaceId: string, sessionId: string) {
  const [row] = await shared!.admin<
    Array<{
      workspaceSessions: number;
      events: number;
      turns: number;
      wakeRows: number;
      wakeRevision: number;
      usageEvents: number;
      updatedAt: Date;
    }>
  >`
    select
      (select count(*)::int from sessions where workspace_id = ${workspaceId}) as "workspaceSessions",
      (select count(*)::int from session_events where workspace_id = ${workspaceId} and session_id = ${sessionId}) as events,
      (select count(*)::int from session_turns where workspace_id = ${workspaceId} and session_id = ${sessionId}) as turns,
      (select count(*)::int from session_workflow_wake_outbox where workspace_id = ${workspaceId} and session_id = ${sessionId}) as "wakeRows",
      coalesce((select wake_revision::int from session_workflow_wake_outbox where workspace_id = ${workspaceId} and session_id = ${sessionId}), 0) as "wakeRevision",
      (select count(*)::int from usage_events where workspace_id = ${workspaceId} and source_resource_id = ${sessionId}) as "usageEvents",
      (select updated_at from sessions where workspace_id = ${workspaceId} and id = ${sessionId}) as "updatedAt"
  `;
  if (!row) throw new Error("durable count query returned no row");
  return row;
}

async function withUsageInsertRevoked<T>(fn: () => Promise<T>): Promise<T> {
  await shared!.admin`revoke insert on table usage_events from opengeni_app`;
  try {
    return await fn();
  } finally {
    await shared!.admin`grant insert on table usage_events to opengeni_app`;
  }
}

async function claimInitialTurnRunning(workspaceId: string, sessionId: string): Promise<void> {
  const claim = await claimSessionWorkForAttempt(client.db, workspaceId, {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  expect(claim).toMatchObject({ action: "claimed" });
  if (claim.action !== "claimed") {
    throw new Error(`initial turn was not legally claimed: ${claim.reason}`);
  }
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("session-create-receipts");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
      throw new Error("PostgreSQL test database unavailable");
    }
    available = false;
    // eslint-disable-next-line no-console
    console.warn("[session-create-receipts] docker unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl, { max: 2 });
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

describe("session_create receipts under FORCE RLS (real PostgreSQL)", () => {
  test("create answers once committed while fanout and workflow wake are still held", async () => {
    if (!available) throw new Error("Session-create post-commit proof requires PostgreSQL");
    const grant = await freshGrant();
    const settings = testSettings({ databaseUrl: shared!.appUrl, sandboxBackend: "none" });
    const workflow = new FakeWorkflowClient();
    const deps = buildDeps(workflow, settings);
    let releaseFanout!: () => void;
    let releaseWake!: () => void;
    const fanoutHeld = new Promise<void>((resolve) => {
      releaseFanout = resolve;
    });
    const wakeHeld = new Promise<void>((resolve) => {
      releaseWake = resolve;
    });
    let fanoutSessionId: string | undefined;
    deps.bus.publish = async (_workspaceId, sessionId) => {
      fanoutSessionId = sessionId;
      await fanoutHeld;
    };
    deps.workflowClient.wakeSessionWorkflow = async (input) => {
      workflow.wakeups.push(input);
      await wakeHeld;
    };
    const server = buildOpenGeniMcpServer(deps, grant);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      // A held Temporal signal and live fanout delay only the run start:
      // the receipt arrives once acceptance has committed.
      const receipt = await Promise.race([
        callMcpTool<McpMutationReceiptType>(server, "session_create", {
          initialMessage: "Synthetic create, never invoke a model",
          model: "scripted-model",
          sandboxBackend: "none",
        }),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("Create waited for transport")), 10_000);
        }),
      ]);
      expect(receipt).toMatchObject({
        committed: true,
        resource: { state: "queued" },
      });
      // Both deliveries started before the answer, so start latency is unchanged.
      expect(workflow.wakeups).toHaveLength(1);
      expect(workflow.wakeups[0]).toMatchObject({
        sessionId: receipt.resource.id,
        wakeRevision: 1,
      });
      expect(fanoutSessionId).toBe(receipt.resource.id);
      expect(await durableCounts(grant.workspaceId, receipt.resource.id)).toMatchObject({
        workspaceSessions: 1,
        events: 4,
        turns: 1,
        wakeRows: 1,
        wakeRevision: 1,
      });
      const session = await getSession(client.db, grant.workspaceId, receipt.resource.id);
      expect(session).toMatchObject({ status: "queued", lastSequence: 4 });
    } finally {
      clearTimeout(timeout);
      releaseFanout();
      releaseWake();
    }
  }, 30_000);

  test.each(["skills", "removed repositories"])(
    "private child inherits %s without using insert authority for updates",
    async (inheritance) => {
      if (!available) return;
      const userId = crypto.randomUUID();
      const access = await ensureManagedAccessForUser(client.db, {
        userId,
        email: `${userId}@example.test`,
        name: "Private parent owner",
      });
      const grant = {
        ...access.workspaceGrants.find((g) => g.workspaceId === access.defaultWorkspaceId)!,
        principalKind: "human_session" as const,
      };
      const workflow = new FakeWorkflowClient();
      const settings = testSettings({ databaseUrl: shared!.appUrl, sandboxBackend: "none" });
      const args = {
        initialMessage: "Private task",
        model: "scripted-model",
        sandboxBackend: "none",
      };
      const skills =
        inheritance === "skills"
          ? [
              {
                files: [
                  {
                    path: "SKILL.md",
                    content: "---\nname: guide\ndescription: A guide\n---\nSteps",
                  },
                ],
              },
            ]
          : [];
      const parent = await createSessionForRequestWithOutcome(
        buildDeps(workflow, settings),
        grant,
        grant.workspaceId,
        { ...args, visibility: "private", skills },
        {
          grant,
          accountGrant: access.accountGrants[0] ?? null,
          authenticatedSubjectId: grant.subjectId,
          contextIntegrity: true,
          canonicalManagedHumanSession: true,
        },
      );
      const sessionId = parent.session.id;
      const removed =
        inheritance === "removed repositories"
          ? [
              {
                id: crypto.randomUUID(),
                resource: {
                  kind: "repository",
                  uri: "https://github.com/acme/removed.git",
                  ref: "main",
                },
                removedAt: new Date().toISOString(),
                sandboxCleanupPending: false,
              },
            ]
          : [];
      if (removed.length)
        await shared!
          .admin`update sessions set removed_repositories = ${shared!.admin.json(removed)} where id = ${sessionId}`;
      const attemptId = crypto.randomUUID();
      const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
        sessionId,
        workflowId: `session-${sessionId}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      if (claim.action !== "claimed") throw new Error("Private parent was not claimed");
      const server = buildServer(
        {
          ...grant,
          principalKind: "agent_attempt",
          metadata: {
            sessionId,
            turnId: claim.turn.id,
            attemptId,
            executionGeneration: claim.turn.executionGeneration,
            firstPartyMcpTools: ["session_create"],
          },
        },
        workflow,
        settings,
      );
      const child = await callMcpTool<McpMutationReceiptType>(server, "session_create", args);
      expect(child).toMatchObject({ committed: true });
      const [row] = await shared!
        .admin`select visibility, owner_subject_id, parent_session_id, parent_turn_id, removed_repositories, skill_set_digest from sessions where id = ${child.resource.id}`;
      expect(row).toMatchObject({
        visibility: "user_private",
        owner_subject_id: grant.subjectId,
        parent_session_id: sessionId,
        parent_turn_id: claim.turn.id,
        removed_repositories: removed,
      });
      if (skills.length) {
        const [root] = await shared!
          .admin`select skill_set_digest from sessions where id = ${sessionId}`;
        expect(root!.skill_set_digest).toBeTruthy();
        expect(row!.skill_set_digest).toBe(root!.skill_set_digest);
      }
    },
    60_000,
  );

  test("records validated Site origin on private native children and preserves keyed replay after archive and rename", async () => {
    if (!available) return;
    const userId = crypto.randomUUID();
    const access = await ensureManagedAccessForUser(client.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Site receipt owner",
    });
    const grant = {
      ...access.workspaceGrants.find(
        (candidate) => candidate.workspaceId === access.defaultWorkspaceId,
      )!,
      principalKind: "human_session" as const,
    };
    const [site] = await shared!.admin<{ id: string }[]>`
      insert into workspace_artifacts (account_id, workspace_id, slug, title, created_by_subject_id)
      values (${grant.accountId}, ${grant.workspaceId}, 'origin-test', 'Analytics', ${grant.subjectId}) returning id`;
    const [version] = await shared!.admin<{ id: string }[]>`
      insert into workspace_artifact_versions (account_id, workspace_id, artifact_id, revision, content_key, size_bytes, operation_key, created_by_subject_id)
      values (${grant.accountId}, ${grant.workspaceId}, ${site!.id}, 1, 'synthetic.html', 1, ${crypto.randomUUID()}, ${grant.subjectId}) returning id`;
    const origin = await resolveSiteSessionOrigin(client.db, grant, site!.id, version!.id);
    expect(origin).toEqual({ siteId: site!.id, title: "Analytics", versionId: version!.id });
    const other = await freshGrant();
    await expect(
      resolveSiteSessionOrigin(client.db, other, site!.id, version!.id),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      resolveSiteSessionOrigin(client.db, grant, site!.id, crypto.randomUUID()),
    ).rejects.toMatchObject({ status: 404 });
    const workflow = new FakeWorkflowClient();
    const settings = testSettings({ databaseUrl: shared!.appUrl, sandboxBackend: "none" });
    const args = {
      initialMessage: "A single Site conversation",
      model: "scripted-model",
      sandboxBackend: "none",
      idempotencyKey: crypto.randomUUID(),
    };
    // Provenance alone is not owning-user authority. A sessionless MCP caller
    // cannot manufacture a private Site root, even with the owner's subject.
    const refused = await withSiteSessionOrigin(origin!, () =>
      callMcpTool<{ error: { diagnostic: { sqlState: string } } }>(
        buildServer(grant, workflow, settings),
        "session_create",
        args,
      ),
    );
    expect(refused).toMatchObject({ error: { diagnostic: { sqlState: "42501" } } });
    const parent = await withSiteSessionOrigin(origin!, () =>
      createSessionForRequestWithOutcome(
        buildDeps(workflow, settings),
        grant,
        grant.workspaceId,
        { ...args, visibility: "private", idempotencyKey: crypto.randomUUID() },
        {
          grant,
          accountGrant: access.accountGrants[0] ?? null,
          authenticatedSubjectId: grant.subjectId,
          contextIntegrity: true,
          canonicalManagedHumanSession: true,
        },
      ),
    );
    const attemptId = crypto.randomUUID();
    const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
      sessionId: parent.session.id,
      workflowId: `session-${parent.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(claim.action).toBe("claimed");
    if (claim.action !== "claimed") throw new Error("Site parent was not claimed");
    const agentGrant: AccessGrant = {
      ...grant,
      principalKind: "agent_attempt",
      metadata: {
        sessionId: parent.session.id,
        turnId: claim.turn.id,
        attemptId,
        executionGeneration: claim.turn.executionGeneration,
        firstPartyMcpTools: ["session_create"],
      },
    };
    const server = buildServer(agentGrant, workflow, settings);
    const created = await withSiteSessionOrigin(origin!, () =>
      callMcpTool<McpMutationReceiptType>(server, "session_create", args),
    );
    expect(created).toMatchObject({ committed: true });
    const sessionId = created.resource.id;
    const [row] = await shared!.admin<
      {
        metadata: Record<string, unknown>;
        parent_session_id: string | null;
        visibility: string;
        owner_subject_id: string;
        site_access_root_id: string;
      }[]
    >`
      select metadata, parent_session_id, visibility, owner_subject_id, site_access_root_id from sessions where id = ${sessionId}`;
    expect(row!.metadata._opengeniSiteOrigin).toEqual(origin);
    expect(row!.parent_session_id).toBe(parent.session.id);
    expect(row!.visibility).toBe("user_private");
    expect(row!.owner_subject_id).toBe(grant.subjectId);
    expect(row!.site_access_root_id).toBe(parent.session.id);
    expect(parent.session.parentSessionId).toBeNull();
    // Analytics: the Site-created conversation's first turn records `site`.
    const siteTurns = await shared!.admin<{ surface: string | null }[]>`
      select surface from session_turns where session_id = ${sessionId}`;
    expect(siteTurns.map((turn) => turn.surface)).toEqual(["site"]);
    // Follow-up Send/Steer from the Site bridge runs in the validated Site
    // scope; a missing or unverifiable origin leaves the command unscoped.
    const surfaceFor = (siteId: string | undefined, versionId: string | undefined) =>
      withOptionalSiteCommandOrigin(client.db, grant, siteId, versionId, async () =>
        resolveTurnSurface({ grant: { ...grant, principalKind: "human_session" } }),
      );
    expect(await surfaceFor(site!.id, version!.id)).toBe("site");
    expect(await surfaceFor(undefined, undefined)).toBe("web");
    expect(await surfaceFor("not-a-uuid", version!.id)).toBe("web");
    expect(await surfaceFor(site!.id, crypto.randomUUID())).toBe("web");
    expect(
      await surfaceFor(site!.id, version!.id).then(() => surfaceFor(undefined, undefined)),
    ).toBe("web");
    await shared!
      .admin`update workspace_artifacts set status = 'archived', title = 'Renamed' where id = ${site!.id}`;
    const renamed = await resolveSiteSessionOrigin(client.db, grant, site!.id, version!.id);
    const replay = await withSiteSessionOrigin(renamed!, () =>
      callMcpTool<McpMutationReceiptType>(server, "session_create", args),
    );
    expect(replay.resource.id).toBe(sessionId);
    expect((await durableCounts(grant.workspaceId, sessionId)).workspaceSessions).toBe(2);
  }, 60_000);

  test("files a new Site conversation in the project of the chat that created the Site", async () => {
    if (!available) return;
    const userId = crypto.randomUUID();
    const access = await ensureManagedAccessForUser(client.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Site project owner",
    });
    const grant = {
      ...access.workspaceGrants.find(
        (candidate) => candidate.workspaceId === access.defaultWorkspaceId,
      )!,
      principalKind: "human_session" as const,
    };
    const workflow = new FakeWorkflowClient();
    const settings = testSettings({ databaseUrl: shared!.appUrl, sandboxBackend: "none" });
    const project = await createChannel(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      name: "UI/UX",
    });
    const other = await createChannel(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      name: "Bugfixes",
    });
    const context = {
      grant,
      accountGrant: access.accountGrants[0] ?? null,
      authenticatedSubjectId: grant.subjectId,
      contextIntegrity: true,
      canonicalManagedHumanSession: true,
    };
    const create = (payload: Record<string, unknown>) =>
      createSessionForRequestWithOutcome(
        buildDeps(workflow, settings),
        grant,
        grant.workspaceId,
        {
          model: "scripted-model",
          sandboxBackend: "none",
          idempotencyKey: crypto.randomUUID(),
          ...payload,
        } as Parameters<typeof createSessionForRequestWithOutcome>[3],
        context,
      );
    const chat = await create({ initialMessage: "Build the audit", channelId: project.id });
    expect(chat.session.channelId).toBe(project.id);
    // The chat publishes the Site.
    const [site] = await shared!.admin<{ id: string }[]>`
      insert into workspace_artifacts (account_id, workspace_id, slug, title, created_by_subject_id)
      values (${grant.accountId}, ${grant.workspaceId}, 'project-test', 'Audit', ${grant.subjectId}) returning id`;
    const version = await shared!.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      const [row] = await tx<{ id: string }[]>`
        insert into workspace_artifact_versions (account_id, workspace_id, artifact_id, revision,
          content_key, size_bytes, operation_key, source_session_id, source_turn_id,
          source_attempt_id, source_execution_generation, created_by_subject_id)
        values (${grant.accountId}, ${grant.workspaceId}, ${site!.id}, 1, 'synthetic.html', 1,
          ${crypto.randomUUID()}, ${chat.session.id}, ${crypto.randomUUID()},
          ${crypto.randomUUID()}, 1, ${grant.subjectId}) returning id`;
      return row!;
    });
    const origin = await resolveSiteSessionOrigin(client.db, grant, site!.id, version.id);
    // The console's Site panel names no project.
    const asked = await withSiteSessionOrigin(origin!, () =>
      create({ initialMessage: "Hello test", visibility: "private" }),
    );
    expect(asked.session.channelId).toBe(project.id);
    expect((await getSession(client.db, grant.workspaceId, asked.session.id))!.channelId).toBe(
      project.id,
    );
    // A project the caller names still wins.
    const filed = await withSiteSessionOrigin(origin!, () =>
      create({ initialMessage: "File it here", visibility: "private", channelId: other.id }),
    );
    expect(filed.session.channelId).toBe(other.id);
  }, 60_000);

  test("MCP project selection files a new session and survives keyed replay", async () => {
    if (!available) return;
    const grant = await freshGrant();
    const project = await createChannel(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      name: "New project",
    });
    const server = buildServer(grant, new FakeWorkflowClient());
    const args = {
      initialMessage: "Work in this project",
      projectId: project.id,
      idempotencyKey: crypto.randomUUID(),
    };
    const created = await callMcpTool<McpMutationReceiptType>(server, "session_create", args);
    expect(created.committed).toBe(true);
    const session = await getSession(client.db, grant.workspaceId, created.resource.id);
    expect(session!.channelId).toBe(project.id);
    const replay = await callMcpTool<McpMutationReceiptType>(server, "session_create", args);
    expect(replay.resource.id).toBe(created.resource.id);
    expect((await getSession(client.db, grant.workspaceId, replay.resource.id))!.channelId).toBe(
      project.id,
    );
  });
  test("runs through a non-superuser, non-BYPASSRLS app role on forced tables", async () => {
    if (!available) return;
    const [role] = await shared!.admin<Array<{ superuser: boolean; bypassRls: boolean }>>`
      select rolsuper as superuser, rolbypassrls as "bypassRls"
      from pg_roles
      where rolname = 'opengeni_app'
    `;
    const forced = await shared!.admin<Array<{ relname: string; forced: boolean }>>`
      select relname, relforcerowsecurity as forced
      from pg_class
      where relname in ('sessions', 'session_events', 'session_turns', 'usage_events')
      order by relname
    `;
    expect(role).toEqual({ superuser: false, bypassRls: false });
    expect(forced).toHaveLength(4);
    expect(forced.every((table) => table.forced)).toBeTrue();
  });

  test("reports keyed state and wake repairs before a pure replay", async () => {
    if (!available) return;
    const grant = await freshGrant();
    const idempotencyKey = `repair-${crypto.randomUUID()}`;
    const initialMessage = `repair fixture ${crypto.randomUUID()}`;
    const settings = testSettings({ databaseUrl: shared!.appUrl, sandboxBackend: "none" });
    // This shell represents a create already admitted by the public boundary,
    // including its immutable agent configuration, but not yet initialized.
    const acceptedAgent = resolveSessionAgentConfigForCreate({
      settings,
      creator: "api",
      request: undefined,
      instructions: undefined,
      workspaceSettings: (await requireWorkspace(client.db, grant.workspaceId)).settings,
      parent: null,
      goal: false,
    }).config;
    expect(acceptedAgent).not.toBeNull();
    const seeded = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage,
      resources: [],
      tools: [],
      metadata: { model: "scripted-model", reasoningEffort: "high" },
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      agentConfig: acceptedAgent,
      createIdempotencyKey: idempotencyKey,
    });
    expect(await durableCounts(grant.workspaceId, seeded.id)).toMatchObject({
      workspaceSessions: 1,
      events: 0,
      turns: 0,
      wakeRows: 0,
      wakeRevision: 0,
    });

    const workflow = new FakeWorkflowClient();
    const server = buildServer(grant, workflow, settings);
    const args = {
      initialMessage,
      model: "scripted-model",
      sandboxBackend: "none",
      idempotencyKey,
    };
    const beforeConflict = await durableCounts(grant.workspaceId, seeded.id);
    const conflict = await callMcpTool<{ error: { code: string } }>(server, "session_create", {
      ...args,
      agent: { capabilities: "none" },
    });
    expect(conflict).toMatchObject({ error: { code: "session_create_conflict" } });
    expect(await durableCounts(grant.workspaceId, seeded.id)).toEqual(beforeConflict);
    expect(workflow.wakeups).toHaveLength(0);

    const repaired = await callMcpTool<McpMutationReceiptType>(server, "session_create", args);
    expect(repaired).toMatchObject({
      operation: "session_create",
      outcome: "repaired",
      changed: true,
      resource: { type: "session", id: seeded.id, state: "queued" },
      idempotency: { status: "applied" },
      facts: { sessionCreateOutcome: "repaired" },
    });
    const afterRepair = await durableCounts(grant.workspaceId, seeded.id);
    expect(afterRepair).toMatchObject({
      workspaceSessions: 1,
      events: 4,
      turns: 1,
      wakeRows: 1,
      wakeRevision: 1,
      usageEvents: 1,
    });
    expect(workflow.wakeups).toHaveLength(1);
    expect((await getSession(client.db, grant.workspaceId, seeded.id))!.agent).toEqual(
      acceptedAgent,
    );

    const wakeRepair = await callMcpTool<McpMutationReceiptType>(server, "session_create", args);
    expect(wakeRepair).toMatchObject({
      outcome: "repaired",
      changed: true,
      resource: { id: seeded.id },
      idempotency: { status: "applied" },
      facts: { sessionCreateOutcome: "repaired" },
    });
    expect(workflow.wakeups).toHaveLength(2);
    expect(await durableCounts(grant.workspaceId, seeded.id)).toMatchObject({
      wakeRevision: 2,
    });

    // Once the initial queued turn has advanced, the same key neither repairs
    // start state nor issues another wake and is therefore a true replay.
    await claimInitialTurnRunning(grant.workspaceId, seeded.id);
    const afterClaim = await durableCounts(grant.workspaceId, seeded.id);
    expect(afterClaim).toMatchObject({
      workspaceSessions: 1,
      events: 4,
      turns: 1,
      wakeRows: 1,
      wakeRevision: 2,
      usageEvents: 1,
    });
    const replayed = await callMcpTool<McpMutationReceiptType>(server, "session_create", args);
    expect(replayed).toMatchObject({
      outcome: "replayed",
      changed: false,
      resource: { id: seeded.id },
      idempotency: { status: "replayed" },
      facts: { sessionCreateOutcome: "replayed" },
    });
    const afterReplay = await durableCounts(grant.workspaceId, seeded.id);
    expect(afterReplay).toMatchObject({
      workspaceSessions: 1,
      events: 4,
      turns: 1,
      wakeRows: 1,
      wakeRevision: 2,
      usageEvents: 1,
    });
    expect(afterReplay.updatedAt.getTime()).toBe(afterClaim.updatedAt.getTime());
    expect(workflow.wakeups).toHaveLength(2);
  });

  test("replays a fully initialized keyed create after its deployment model leaves the catalog", async () => {
    if (!available) return;
    const grant = await freshGrant();
    const workflow = new FakeWorkflowClient();
    const settings = testSettings({
      databaseUrl: shared!.appUrl,
      sandboxBackend: "none",
      modelCatalogSource: "database",
    });
    const server = buildServer(grant, workflow, settings);
    const idempotencyKey = `catalog-replay-${crypto.randomUUID()}`;
    const args = {
      initialMessage: `catalog replay fixture ${crypto.randomUUID()}`,
      model: "catalog-replay-model",
      sandboxBackend: "none",
      idempotencyKey,
    };

    try {
      await shared!.admin`
        insert into deployment_model_catalog (singleton, document, version)
        values (
          true,
          ${shared!.admin.json({ schemaVersion: 1, builtInModels: ["catalog-replay-model"] })}::jsonb,
          1
        )
        on conflict (singleton) do update set
          document = excluded.document,
          version = excluded.version,
          updated_at = now()
      `;
      const created = await callMcpTool<McpMutationReceiptType>(server, "session_create", args);
      expect(created).toMatchObject({
        outcome: "created",
        changed: true,
        idempotency: { status: "applied" },
      });

      await shared!.admin`
        update deployment_model_catalog
        set
          document = ${shared!.admin.json({ schemaVersion: 1, builtInModels: ["replacement-model"] })}::jsonb,
          version = version + 1,
          updated_at = now()
        where singleton = true
      `;

      const wakeRepair = await callMcpTool<McpMutationReceiptType>(server, "session_create", args);
      expect(wakeRepair).toMatchObject({
        outcome: "repaired",
        changed: true,
        resource: { id: created.resource.id },
        idempotency: { status: "applied" },
      });
      expect(workflow.wakeups).toHaveLength(2);

      await claimInitialTurnRunning(grant.workspaceId, created.resource.id);
      const replayed = await callMcpTool<McpMutationReceiptType>(server, "session_create", args);
      expect(replayed).toMatchObject({
        outcome: "replayed",
        changed: false,
        resource: { id: created.resource.id },
        idempotency: { status: "replayed" },
      });
      expect(workflow.wakeups).toHaveLength(2);
    } finally {
      await shared!.admin`delete from deployment_model_catalog`;
    }
  });

  test("returns a committed non-retryable receipt when keyless usage recording fails", async () => {
    if (!available) return;
    const grant = await freshGrant();
    const workflow = new FakeWorkflowClient();
    const server = buildServer(grant, workflow);

    await withUsageInsertRevoked(async () => {
      const receipt = await callMcpTool<McpMutationReceiptType>(server, "session_create", {
        initialMessage: `keyless usage failure ${crypto.randomUUID()}`,
        model: "scripted-model",
        sandboxBackend: "none",
      });
      expect(receipt).toMatchObject({
        operation: "session_create",
        committed: true,
        outcome: "partial_failure",
        changed: true,
        resource: { type: "session", state: "queued" },
        idempotency: { status: "not_requested" },
        partialFailure: { stage: "usage_recording", retryable: false },
        facts: { sessionCreateOutcome: "created" },
        nextAction: {
          tool: "session_get",
          arguments: { sessionId: receipt.resource.id },
        },
      });
      expect(receipt.warnings).toEqual([
        "The session committed, but usage recording failed. Do not retry this keyless request; inspect the returned session.",
      ]);
      expect(await durableCounts(grant.workspaceId, receipt.resource.id)).toMatchObject({
        workspaceSessions: 1,
        events: 4,
        turns: 1,
        wakeRows: 1,
        wakeRevision: 1,
        usageEvents: 0,
      });
      expect(workflow.wakeups).toHaveLength(1);
      // Deliberately no keyless retry: the returned receipt says it would be unsafe.
    });
  });

  test("keeps a failed keyed usage retry safe and truthful", async () => {
    if (!available) return;
    const grant = await freshGrant();
    const workflow = new FakeWorkflowClient();
    const server = buildServer(grant, workflow);
    const idempotencyKey = `usage-failure-${crypto.randomUUID()}`;
    const args = {
      initialMessage: `keyed usage failure ${crypto.randomUUID()}`,
      model: "scripted-model",
      sandboxBackend: "none",
      idempotencyKey,
    };

    await withUsageInsertRevoked(async () => {
      const first = await callMcpTool<McpMutationReceiptType>(server, "session_create", args);
      const wakeRepair = await callMcpTool<McpMutationReceiptType>(server, "session_create", args);
      expect(first).toMatchObject({
        committed: true,
        outcome: "partial_failure",
        changed: true,
        idempotency: { status: "applied" },
        partialFailure: { stage: "usage_recording", retryable: true },
        facts: { sessionCreateOutcome: "created" },
      });
      expect(wakeRepair).toMatchObject({
        committed: true,
        outcome: "partial_failure",
        changed: true,
        resource: { id: first.resource.id },
        idempotency: { status: "applied" },
        partialFailure: { stage: "usage_recording", retryable: true },
        facts: { sessionCreateOutcome: "repaired" },
      });
      await claimInitialTurnRunning(grant.workspaceId, first.resource.id);
      const afterClaim = await durableCounts(grant.workspaceId, first.resource.id);
      expect(afterClaim).toMatchObject({
        workspaceSessions: 1,
        events: 4,
        turns: 1,
        wakeRows: 1,
        wakeRevision: 2,
        usageEvents: 0,
      });
      const replay = await callMcpTool<McpMutationReceiptType>(server, "session_create", args);
      expect(replay).toMatchObject({
        committed: true,
        outcome: "partial_failure",
        changed: false,
        resource: { id: first.resource.id },
        idempotency: { status: "replayed" },
        partialFailure: { stage: "usage_recording", retryable: true },
        facts: { sessionCreateOutcome: "replayed" },
      });
      expect(first.warnings).toEqual([
        "The session committed, but usage recording failed. Retry only with the same idempotency key.",
      ]);
      expect(wakeRepair.warnings).toEqual(first.warnings);
      expect(replay.warnings).toEqual(first.warnings);
      expect(workflow.wakeups).toHaveLength(2);
      const afterReplay = await durableCounts(grant.workspaceId, first.resource.id);
      expect(afterReplay).toMatchObject({
        workspaceSessions: 1,
        events: 4,
        turns: 1,
        wakeRows: 1,
        wakeRevision: 2,
        usageEvents: 0,
      });
      expect(afterReplay.updatedAt.getTime()).toBe(afterClaim.updatedAt.getTime());
    });
  });
});
