import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { Hono } from "hono";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { BrowserControlRequestError } from "@opengeni/runtime/sandbox";
import {
  acquireLease,
  claimSessionWorkForAttempt,
  commitWarmingToWarm,
  createDb,
  createEnrollment,
  createSandbox,
  createSession,
  forceDrainOverLimitViewerOnlyBoxes,
  getSession,
  listSessionEvents,
  listSessionMcpServersForRun,
  listSessionTurns,
  reapStaleLeaseHolders,
  readLease,
  SandboxOrganizationBoxLimitError,
  SandboxViewerAdmissionBlockedError,
  waitWhileLeaseWarming,
  type Database,
  type DbClient,
  type LeaseSnapshot,
} from "@opengeni/db";
import { GitShowResponse, signDelegatedAccessToken, type AccessGrant } from "@opengeni/contracts";
import { createSessionForRequest } from "@opengeni/core";
import { UNSERVED_HOST_SANDBOX_BACKEND_MESSAGE, admitSandboxCreate } from "@opengeni/config";
import {
  establishSandboxSessionFromEnvelope,
  PROVIDER_REGISTRY,
  SandboxResumeStateUnavailableError,
  serializeEstablishedSandboxEnvelope,
  type EstablishedSandboxSession,
} from "@opengeni/runtime";
import {
  attachViewer,
  detachViewer,
  ensureSessionGroupReady,
  heartbeatSessionViewer,
  viewerAdmissionRefusal,
} from "../src/sandbox/viewer";
import {
  WARMING_POLL_INTERVAL_MS,
  WARMING_POLL_MAX_INTERVAL_MS,
  withChannelA,
  withChannelARead,
} from "../src/sandbox/channel-a";
import * as rematerialize from "../src/sandbox/rematerialize";
import { ApiHttpError, apiErrorRetryAfterSeconds } from "../src/http/api-error";
import { registerSessionRoutes } from "../src/routes/sessions";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import { HTTPException } from "hono/http-exception";
import { errorMessage } from "@opengeni/contracts/values";

const TEST_SANDBOX_CREATE_ADMISSION = {
  accountId: "test-account",
  workspaceId: "test-workspace",
  sandboxGroupId: "test-group",
  leaseId: "test-lease",
  leaseEpoch: 1,
  bounded: false,
};

// P1.4 — the shared-sandbox MCP surface (create-session resolution) + the
// API-direct viewer-holder lifecycle, driven through the REAL packages/db lease
// fns + the REAL createSessionForRequest resolution against a THROWAWAY postgres
// (pgvector/pgvector:pg16, the migration baseline's CREATE EXTENSION vector). Mirrors the
// sandbox-leases harness: package fns connect as the NON-superuser opengeni_app
// (so FORCE RLS applies); accounts/workspaces are seeded as the superuser.
//
//   SHARED:
//   - A("new") then B("shared"/{groupId:A's group}) fan into ONE lease row.
//   - the default rule: MCP-from-session ⇒ shared, top-level ⇒ new.
//   - cross-workspace {groupId} → 404 (the mandatory-workspaceId assertion).
//   - "shared" from top-level ⇒ 422.
//   VIEWER:
//   - a viewer holder keeps a warm box alive with NO turn running; the reaper
//     does NOT terminate it.
//   - release the viewer → the reaper drains/terminates.
//   - heartbeat refreshes the holder; a stale-epoch heartbeat is rejected.

let available = true;
let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;
const seededLocalBoxes: EstablishedSandboxSession[] = [];

// The settings the create path + the viewer path read. sandboxBackend:"none"
// keeps the resolution tests box-free (no real provider); the warm-box viewer
// tests pre-seed a WARM lease so the holder attaches without an establish.
const settings = testSettings({
  sandboxBackend: "none",
  sandboxOwnershipEnabled: true,
  // Tight cadence so the reaper drains a released box quickly in-test.
  sandboxLeaseTtlMs: 1_000,
  sandboxViewerHolderTtlMs: 1_000,
  sandboxIdleGraceMs: 500,
  // env-aware grouping tests attach a workspace Environment/Variable Set at create.
  environmentsEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
});

// The viewer-lifecycle tests run real `local` boxes, so their deployment
// default is `local`: a host backend is served only as the deployment default.
const localDeploymentSettings = testSettings({ ...settings, sandboxBackend: "local" });

async function freshWorkspace(): Promise<{ accountId: string; workspaceId: string }> {
  const [a] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('acct') returning id`;
  const [w] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${a!.id}, 'ws') returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id) values (${w!.id}, ${a!.id})`;
  return { accountId: a!.id, workspaceId: w!.id };
}

// A stub workflowClient — the create path only calls wakeSessionWorkflow.
function stubWorkflowClient(): SessionWorkflowClient {
  const noop = async () => {};
  return {
    signalUserMessage: noop,
    wakeSessionWorkflow: noop,
    requestSessionWorkflowWakeDispatch: noop,
    signalApprovalDecision: noop,
    signalSessionControl: noop,
    syncScheduledTask: noop,
    deleteScheduledTaskSchedule: noop,
    triggerScheduledTask: noop,
  } as unknown as SessionWorkflowClient;
}

function deps(bus: MemoryEventBus): ApiRouteDeps {
  return {
    settings,
    db,
    bus,
    workflowClient: stubWorkflowClient(),
    githubStateSecret: "x",
    objectStorage: null,
    documentIndexer: { indexDocument: async () => {} },
    getDocumentServices: () => ({}) as never,
    resumeBoxById: async () => {
      throw new Error("resumeBoxById should not be called in these tests (backend=none)");
    },
  } as unknown as ApiRouteDeps;
}

// A grant. `fromSessionId` simulates the worker-signed sessionId claim that
// createSessionForRequest reads as the parent (the from-inside-a-session case).
function grant(accountId: string, workspaceId: string, fromSessionId?: string): AccessGrant {
  return {
    accountId,
    workspaceId,
    subjectId: "subject",
    permissions: ["sessions:create", "sessions:read"],
    ...(fromSessionId
      ? { metadata: { sessionId: fromSessionId, firstPartyMcpTools: ["session_create"] } }
      : {}),
  };
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("sandbox-shared-and-viewer");
  if (!shared) {
    available = false;
    // eslint-disable-next-line no-console
    console.warn("[sandbox-shared-and-viewer] docker unavailable, skipping");
    return;
  }
  admin = shared.admin;
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterAll(async () => {
  for (const established of seededLocalBoxes.splice(0)) {
    await closeSeedBox(established);
  }
  try {
    await client?.close();
  } catch {
    /* noop */
  }
  await shared?.release();
}, 180_000);

describe("P1.4 shared-sandbox create resolution (real createSessionForRequest + RLS)", () => {
  test("top-level create (no parent claim) ⇒ 'new' (its own singleton group; group ≡ id)", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const bus = new MemoryEventBus();
    const session = await createSessionForRequest(
      deps(bus),
      grant(accountId, workspaceId),
      workspaceId,
      {
        initialMessage: "hello",
      },
    );
    // Singleton group: sandbox_group_id == the new session's own id.
    expect(session.sandboxGroupId).toBe(session.id);
    expect(session.parentSessionId).toBeNull();
    expect(session.initialTurnId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    // Queued work is not yet the session's active execution pointer.
    expect(session.activeTurnId).toBeNull();
  }, 60_000);

  test("realtime-first create returns an idle session without fabricating an initial turn", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const session = await createSessionForRequest(
      deps(new MemoryEventBus()),
      grant(accountId, workspaceId),
      workspaceId,
      { startMode: "realtime" },
    );

    expect(session.status).toBe("idle");
    expect(session.initialTurnId).toBeNull();
    expect(session.activeTurnId).toBeNull();
    expect(await listSessionTurns(db, workspaceId, session.id)).toEqual([]);
    expect(
      (await listSessionEvents(db, workspaceId, session.id)).map((event) => event.type),
    ).toEqual(["session.created"]);
  }, 60_000);

  test("from-inside-a-session (parent claim) ⇒ default 'shared' (joins the creator's group)", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const bus = new MemoryEventBus();
    // A: the creator/founder (top-level).
    const a = await createSessionForRequest(deps(bus), grant(accountId, workspaceId), workspaceId, {
      initialMessage: "founder",
    });
    // B: spawned FROM INSIDE A (the worker-signed sessionId claim == A.id),
    // sandbox OMITTED ⇒ default 'shared' (I10/OD-S1 default rule).
    const b = await createSessionForRequest(
      deps(bus),
      grant(accountId, workspaceId, a.id),
      workspaceId,
      {
        initialMessage: "spawned",
      },
    );
    expect(b.sandboxGroupId).toBe(a.sandboxGroupId);
    expect(b.parentSessionId).toBe(a.id);
    // The parent uses capability-first defaults, but this worker-signed grant
    // is narrower. Persist the intersection so runtime null-default handling
    // cannot let the child out-rank its actual creator.
    expect(b.firstPartyMcpPermissions).toEqual(["sessions:read", "sessions:create"]);
    // Distinct sessions, same group (one box, two conversations).
    expect(b.id).not.toBe(a.id);
  }, 60_000);

  test("child resource defaults exclude parent uploads and preserve explicit overrides", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const bus = new MemoryEventBus();
    const parent = await createSessionForRequest(
      deps(bus),
      grant(accountId, workspaceId),
      workspaceId,
      {
        initialMessage: "parent with repository",
        resources: [
          { kind: "repository", uri: "https://github.com/acme/project.git", ref: "main" },
        ],
      },
    );
    const file = { kind: "file" as const, fileId: crypto.randomUUID() };
    // Seed an existing upload reference without an object-storage fixture. An
    // implicit child must not resolve it or require storage to be configured.
    await admin`update sessions set resources = ${JSON.stringify([...parent.resources, file])}::jsonb where id = ${parent.id}`;
    for (const sandbox of [undefined, "new"] as const) {
      const child = await createSessionForRequest(
        deps(bus),
        grant(accountId, workspaceId, parent.id),
        workspaceId,
        { initialMessage: "child", ...(sandbox ? { sandbox } : {}) },
      );
      expect(child.resources).toEqual(parent.resources);
      const messages = (await listSessionEvents(db, workspaceId, child.id)).filter(
        (event) => event.type === "user.message",
      );
      expect(messages).toHaveLength(1);
      expect(messages[0]!.payload.resources).toEqual(parent.resources);
    }
    const empty = await createSessionForRequest(
      deps(bus),
      grant(accountId, workspaceId, parent.id),
      workspaceId,
      { initialMessage: "no resources", resources: [] },
    );
    expect(empty.resources).toEqual([]);
    // Explicit file selection still enters normal file validation, rather than
    // being silently filtered by the repository-only inheritance policy.
    await expect(
      createSessionForRequest(deps(bus), grant(accountId, workspaceId, parent.id), workspaceId, {
        initialMessage: "explicit upload",
        resources: [file],
      }),
    ).rejects.toThrow("object storage is not configured");
  }, 60_000);

  test("a child inherits omitted mixed-provider repositories, tools, and encrypted MCP context", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const bus = new MemoryEventBus();
    const parentGrant: AccessGrant = {
      ...grant(accountId, workspaceId),
      permissions: ["sessions:create", "sessions:read", "mcp_servers:attach"],
    };
    const parent = await createSessionForRequest(deps(bus), parentGrant, workspaceId, {
      initialMessage: "manager with provider context",
      resources: [
        {
          kind: "repository",
          uri: "https://github.com/acme/frontend.git",
          ref: "main",
          provider: "github",
          credentialBindingId: "github-primary",
          access: "write",
        },
        {
          kind: "repository",
          uri: "https://gitlab.com/acme/backend.git",
          ref: "main",
          provider: "gitlab",
          credentialBindingId: "gitlab-primary",
          access: "write",
        },
        {
          kind: "repository",
          uri: "https://dev.azure.com/acme/platform/_git/infra.git",
          ref: "main",
          provider: "azure_devops",
          credentialBindingId: "azure-primary",
          access: "read",
        },
        {
          kind: "repository",
          uri: "https://github.com/acme/docs.git",
          ref: "release",
          provider: "github",
          credentialBindingId: "github-secondary",
          access: "read",
        },
      ],
      skills: [
        {
          name: "release",
          files: [
            {
              path: "SKILL.md",
              content: "---\nname: release\ndescription: Prepare a release.\n---\n# Release\n",
            },
          ],
        },
      ],
      mcpServers: [
        {
          id: "provider-github",
          name: "Host GitHub",
          url: "https://mcp.example.test/github",
          allowedTools: ["get_pull_request", "create_comment"],
          timeoutMs: 17_000,
          cacheToolsList: true,
          requireApproval: ["create_comment"],
          connectionRef: {
            connectionId: "github-primary",
            providerDomain: "github.com",
            kind: "app_install",
          },
        },
        {
          id: "private-api",
          url: "https://mcp.example.test/private",
          headers: { Authorization: "Bearer inherited-secret" },
        },
      ],
      tools: [
        { kind: "mcp", id: "provider-github" },
        { kind: "mcp", id: "private-api" },
      ],
    });

    // The child grant deliberately lacks mcp_servers:attach. Omission delegates
    // only the parent's already-authorized snapshot; it cannot attach a new MCP.
    const child = await createSessionForRequest(
      deps(bus),
      grant(accountId, workspaceId, parent.id),
      workspaceId,
      { initialMessage: "worker using the manager context" },
    );

    expect(child.parentSessionId).toBe(parent.id);
    expect(child.resources).toEqual(parent.resources);
    expect(child.skills).toEqual(parent.skills);
    expect(child.tools).toEqual(parent.tools);
    expect([...child.mcpServers].sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      {
        id: "private-api",
        name: null,
        url: "https://mcp.example.test/private",
        headerNames: ["Authorization"],
        credentialVersion: 1,
        requireApproval: false,
        connectionRef: null,
      },
      {
        id: "provider-github",
        name: "Host GitHub",
        url: "https://mcp.example.test/github",
        headerNames: [],
        credentialVersion: 1,
        requireApproval: ["create_comment"],
        connectionRef: {
          connectionId: "github-primary",
          providerDomain: "github.com",
          kind: "app_install",
        },
      },
    ]);
    const attemptId = crypto.randomUUID();
    const claim = await claimSessionWorkForAttempt(db, workspaceId, {
      sessionId: child.id,
      workflowId: child.temporalWorkflowId,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(claim.action).toBe("claimed");
    const inheritedForRun = await listSessionMcpServersForRun(
      db,
      workspaceId,
      child.id,
      attemptId,
      Buffer.alloc(32, 7),
    );
    expect([...inheritedForRun].sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      expect.objectContaining({
        id: "private-api",
        headers: { Authorization: "Bearer inherited-secret" },
      }),
      expect.objectContaining({
        id: "provider-github",
        allowedTools: ["get_pull_request", "create_comment"],
        timeoutMs: 17_000,
        cacheToolsList: true,
        requireApproval: ["create_comment"],
        headers: {},
      }),
    ]);
  }, 60_000);

  test("explicit empty child execution-context arrays opt out of inheritance", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const bus = new MemoryEventBus();
    const parent = await createSessionForRequest(
      deps(bus),
      {
        ...grant(accountId, workspaceId),
        permissions: ["sessions:create", "sessions:read", "mcp_servers:attach"],
      },
      workspaceId,
      {
        initialMessage: "manager",
        resources: [
          {
            kind: "repository",
            uri: "https://gitlab.com/acme/service.git",
            ref: "main",
            provider: "gitlab",
            credentialBindingId: "gitlab-primary",
          },
        ],
        mcpServers: [{ id: "provider-gitlab", url: "https://mcp.example.test/gitlab" }],
        tools: [{ kind: "mcp", id: "provider-gitlab" }],
      },
    );
    const child = await createSessionForRequest(
      deps(bus),
      grant(accountId, workspaceId, parent.id),
      workspaceId,
      {
        initialMessage: "isolated worker",
        resources: [],
        tools: [],
        mcpServers: [],
        sandbox: "new",
      },
    );
    expect(child.resources).toEqual([]);
    expect(child.mcpServers).toEqual([]);
    expect(child.tools).not.toContainEqual({
      kind: "mcp",
      id: "provider-gitlab",
    });
    expect(child.sandboxGroupId).toBe(child.id);
  }, 60_000);

  test("explicit child execution-context fields override independently", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const bus = new MemoryEventBus();
    const parent = await createSessionForRequest(
      deps(bus),
      {
        ...grant(accountId, workspaceId),
        permissions: ["sessions:create", "sessions:read", "mcp_servers:attach"],
      },
      workspaceId,
      {
        initialMessage: "manager",
        resources: [
          {
            kind: "repository",
            uri: "https://dev.azure.com/acme/platform/_git/service.git",
            ref: "main",
            provider: "azure_devops",
            credentialBindingId: "azure-primary",
          },
        ],
        mcpServers: [{ id: "provider-azure", url: "https://mcp.example.test/azure" }],
        tools: [{ kind: "mcp", id: "provider-azure" }],
        skills: [
          {
            name: "release",
            files: [
              {
                path: "SKILL.md",
                content: "---\nname: release\ndescription: Prepare a release.\n---\n# Release\n",
              },
            ],
          },
        ],
      },
    );

    const withoutRepositories = await createSessionForRequest(
      deps(bus),
      grant(accountId, workspaceId, parent.id),
      workspaceId,
      { initialMessage: "no repositories", resources: [] },
    );
    expect(withoutRepositories.resources).toEqual([]);
    expect(withoutRepositories.mcpServers).toEqual(parent.mcpServers);
    expect(withoutRepositories.tools).toEqual(parent.tools);
    expect(withoutRepositories.skills).toEqual(parent.skills);

    const withoutSelectedTools = await createSessionForRequest(
      deps(bus),
      grant(accountId, workspaceId, parent.id),
      workspaceId,
      { initialMessage: "no selected provider tools or skills", tools: [], skills: [] },
    );
    expect(withoutSelectedTools.resources).toEqual(parent.resources);
    expect(withoutSelectedTools.mcpServers).toEqual(parent.mcpServers);
    expect(withoutSelectedTools.tools).not.toContainEqual({
      kind: "mcp",
      id: "provider-azure",
    });
    expect(withoutSelectedTools.skills).toEqual([]);
  }, 60_000);

  test("a child still needs mcp_servers:attach to replace inheritance with a new endpoint", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const bus = new MemoryEventBus();
    const parent = await createSessionForRequest(
      deps(bus),
      grant(accountId, workspaceId),
      workspaceId,
      { initialMessage: "manager" },
    );
    await expect(
      createSessionForRequest(deps(bus), grant(accountId, workspaceId, parent.id), workspaceId, {
        initialMessage: "worker",
        mcpServers: [{ id: "invented", url: "https://mcp.example.test/invented" }],
      }),
    ).rejects.toMatchObject({ status: 403 });
  }, 60_000);

  test("an exact worker-signed caller inherits the frozen initiating subject", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const bus = new MemoryEventBus();
    const parent = await createSessionForRequest(
      deps(bus),
      grant(accountId, workspaceId),
      workspaceId,
      { initialMessage: "manager" },
    );
    const [parentTurn] = await listSessionTurns(db, workspaceId, parent.id);
    if (!parentTurn) throw new Error("Parent turn was not created");
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(db, workspaceId, {
      sessionId: parent.id,
      workflowId: `session-${parent.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(claimed.action).toBe("claimed");
    const childGrant: AccessGrant = {
      accountId,
      workspaceId,
      subjectId: "worker:first-party-mcp",
      subjectLabel: "Opengeni worker",
      permissions: ["sessions:create", "sessions:read"],
      metadata: {
        sessionId: parent.id,
        turnId: parentTurn.id,
        attemptId,
        executionGeneration: 1,
      },
    };
    const child = await createSessionForRequest(deps(bus), childGrant, workspaceId, {
      initialMessage: "worker",
    });
    expect(child.createdBy).toEqual(parentTurn.initiator);
    expect(child.createdBy.kind).toBe("subject");
    expect(child.createdByContext.via).toEqual([
      {
        kind: "agent",
        sessionId: parent.id,
        turnId: parentTurn.id,
        attemptId,
        executionGeneration: 1,
      },
    ]);
    const [childTurn] = await listSessionTurns(db, workspaceId, child.id);
    expect(childTurn?.initiator).toEqual(parentTurn.initiator);
  }, 60_000);

  test("an agent session create rejects a caller attempt that no longer owns the turn", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const bus = new MemoryEventBus();
    const parent = await createSessionForRequest(
      deps(bus),
      grant(accountId, workspaceId),
      workspaceId,
      { initialMessage: "manager" },
    );
    const [parentTurn] = await listSessionTurns(db, workspaceId, parent.id);
    if (!parentTurn) throw new Error("Parent turn was not created");
    const staleGrant: AccessGrant = {
      accountId,
      workspaceId,
      subjectId: "worker:first-party-mcp",
      subjectLabel: "Opengeni worker",
      permissions: ["sessions:create", "sessions:read"],
      metadata: {
        sessionId: parent.id,
        turnId: parentTurn.id,
        attemptId: crypto.randomUUID(),
        executionGeneration: 1,
      },
    };
    await expect(
      createSessionForRequest(deps(bus), staleGrant, workspaceId, {
        initialMessage: "must not be created",
      }),
    ).rejects.toMatchObject({ status: 403 });
  }, 60_000);

  test("explicit 'new' from inside a session opts OUT of sharing", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const bus = new MemoryEventBus();
    const a = await createSessionForRequest(deps(bus), grant(accountId, workspaceId), workspaceId, {
      initialMessage: "founder",
    });
    const b = await createSessionForRequest(
      deps(bus),
      grant(accountId, workspaceId, a.id),
      workspaceId,
      {
        initialMessage: "private",
        sandbox: "new",
      },
    );
    expect(b.sandboxGroupId).toBe(b.id);
    expect(b.sandboxGroupId).not.toBe(a.sandboxGroupId);
  }, 60_000);

  test("'shared' from a top-level grant (no parent) ⇒ 422", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const bus = new MemoryEventBus();
    await expect(
      createSessionForRequest(deps(bus), grant(accountId, workspaceId), workspaceId, {
        initialMessage: "x",
        sandbox: "shared",
      }),
    ).rejects.toMatchObject({ status: 422 });
  }, 60_000);

  test("explicit 'shared' plus targetSandboxId ⇒ 422 (a machine target is an own-box home)", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const bus = new MemoryEventBus();
    const parent = await createSessionForRequest(
      deps(bus),
      grant(accountId, workspaceId),
      workspaceId,
      { initialMessage: "manager" },
    );
    await expect(
      createSessionForRequest(deps(bus), grant(accountId, workspaceId, parent.id), workspaceId, {
        initialMessage: "pin to a machine while sharing",
        sandbox: "shared",
        targetSandboxId: crypto.randomUUID(),
      }),
    ).rejects.toMatchObject({
      status: 422,
      message:
        "targetSandboxId requires an own sandbox (omit sandbox or pass 'new'); it cannot join a shared group",
    });
  }, 60_000);

  test("explicit {groupId} plus targetSandboxId ⇒ 422 (a machine target cannot join a sibling group)", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const bus = new MemoryEventBus();
    const parent = await createSessionForRequest(
      deps(bus),
      grant(accountId, workspaceId),
      workspaceId,
      { initialMessage: "manager" },
    );
    await expect(
      createSessionForRequest(deps(bus), grant(accountId, workspaceId, parent.id), workspaceId, {
        initialMessage: "pin to a machine while joining a group",
        sandbox: { groupId: parent.sandboxGroupId },
        targetSandboxId: crypto.randomUUID(),
      }),
    ).rejects.toMatchObject({
      status: 422,
      message:
        "targetSandboxId requires an own sandbox (omit sandbox or pass 'new'); it cannot join a shared group",
    });
  }, 60_000);

  test("targetSandboxId is consumed (seedTargetSandbox path) — rejects on a backend:'none' session", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const bus = new MemoryEventBus();
    // Create-time machine targeting (A-2a): a named targetSandboxId seeds the
    // active-sandbox pointer inside createAndStartSession. The harness settings
    // pin sandboxBackend:"none", so the seed guard fires — proving the payload
    // field actually reaches finishStartSession's seedTargetSandbox (not parsed
    // away). The ownership/liveness validation for a real target is covered by
    // the swapActiveSandbox / setActiveSandbox enrollment tests.
    await expect(
      createSessionForRequest(deps(bus), grant(accountId, workspaceId), workspaceId, {
        initialMessage: "pin to a machine",
        targetSandboxId: crypto.randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 422 });
  }, 60_000);

  test("a large sandbox: only sessions that ask get it, children share by size, and a create never fails over it", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const bus = new MemoryEventBus();
    const compute = testSettings({
      ...settings,
      sandboxBackend: "compute",
      computeLargeMemoryMib: 16_384,
    });
    const offered = { ...deps(bus), settings: compute } as ApiRouteDeps;
    const create = (
      parent: string | undefined,
      request: Record<string, unknown>,
      routeDeps: ApiRouteDeps = offered,
    ) =>
      createSessionForRequest(routeDeps, grant(accountId, workspaceId, parent), workspaceId, {
        initialMessage: "work",
        ...request,
      });

    // The default is unchanged: nothing asked, nothing large.
    const plain = await create(undefined, {});
    expect(plain.sandboxSize).toBeUndefined();
    const large = await create(undefined, { sandboxSize: "large" });
    expect(large.sandboxSize).toBe("large");
    expect(large.sandboxGroupId).toBe(large.id);

    // A child that omits the size shares its creator's box and its size.
    const sharer = await create(large.id, {});
    expect(sharer.sandboxGroupId).toBe(large.sandboxGroupId);
    expect(sharer.sandboxSize).toBe("large");
    // A child asking for a size its creator's box does not have gets its own box.
    const bigger = await create(plain.id, { sandboxSize: "large" });
    expect(bigger.sandboxGroupId).toBe(bigger.id);
    expect(bigger.sandboxSize).toBe("large");
    const smaller = await create(large.id, { sandboxSize: "standard" });
    expect(smaller.sandboxGroupId).toBe(smaller.id);
    expect(smaller.sandboxSize).toBeUndefined();
    // A child asking for the size its creator's box has shares it.
    const same = await create(large.id, { sandboxSize: "large" });
    expect(same.sandboxGroupId).toBe(large.sandboxGroupId);
    // An explicit join keeps the box's size whatever was asked.
    const joined = await create(undefined, {
      sandbox: { groupId: plain.sandboxGroupId },
      sandboxSize: "large",
    });
    expect(joined.sandboxGroupId).toBe(plain.sandboxGroupId);
    expect(joined.sandboxSize).toBeUndefined();
    const joinedLarge = await create(undefined, { sandbox: { groupId: large.sandboxGroupId } });
    expect(joinedLarge.sandboxSize).toBe("large");

    // Where the deployment has no large size, the session is created at the
    // standard size, and a child keeps sharing its creator's box.
    const notOffered = {
      ...deps(bus),
      settings: testSettings({ ...settings, sandboxBackend: "compute" }),
    } as ApiRouteDeps;
    const unavailable = await create(undefined, { sandboxSize: "large" }, notOffered);
    expect(unavailable.sandboxSize).toBeUndefined();
    const unavailableChild = await create(plain.id, { sandboxSize: "large" }, notOffered);
    expect(unavailableChild.sandboxGroupId).toBe(plain.sandboxGroupId);
    expect(unavailableChild.sandboxSize).toBeUndefined();
    // A boxless session is never large.
    const boxless = await create(undefined, { sandboxSize: "large", sandboxBackend: "none" });
    expect(boxless.sandboxSize).toBeUndefined();

    // A Free organization's boxes are never large: its sessions are created
    // standard, and a child asking for large keeps sharing its creator's box.
    const free = await freshWorkspace();
    await admin`insert into organization_plans (account_id, plan_key, status)
      values (${free.accountId}, 'free', 'active')`;
    const freeCreate = (parent: string | undefined, request: Record<string, unknown>) =>
      createSessionForRequest(
        offered,
        grant(free.accountId, free.workspaceId, parent),
        free.workspaceId,
        { initialMessage: "work", ...request },
      );
    const freeTop = await freeCreate(undefined, { sandboxSize: "large" });
    expect(freeTop.sandboxSize).toBeUndefined();
    const freeChild = await freeCreate(freeTop.id, { sandboxSize: "large" });
    expect(freeChild.sandboxGroupId).toBe(freeTop.sandboxGroupId);
    expect(freeChild.sandboxSize).toBeUndefined();
  }, 60_000);

  test("opening a desktop, terminal or file editor goes through the organization's large-box cap", async () => {
    if (!available) return;
    const spawned: (string | undefined)[] = [];
    const stop = new Error("stop before the provider");
    const spawner = spyOn(rematerialize, "establishApiSandboxSpawner").mockImplementation(
      async (input) => {
        spawned.push(input.settings.sandboxSize);
        throw stop;
      },
    );
    try {
      for (const cap of [0, 3]) {
        const computeSettings = testSettings({
          ...settings,
          sandboxBackend: "compute",
          sandboxOwnershipEnabled: true,
          computeLargeMemoryMib: 16_384,
          computeLargeMaxPerOrganization: cap,
        });
        for (const open of ["viewer", "channel-a"] as const) {
          const { accountId, workspaceId } = await freshWorkspace();
          const session = await createSession(db, {
            accountId,
            workspaceId,
            initialMessage: "open a large box",
            resources: [],
            metadata: {},
            model: "m",
            reasoningEffort: "medium",
            latencyMode: "standard",
            sandboxBackend: "compute",
            sandboxSize: "large",
          });
          const attempt =
            open === "viewer"
              ? attachViewer(
                  { db, settings: computeSettings },
                  { accountId, workspaceId, session: session as never },
                )
              : withChannelA(
                  { db, settings: computeSettings, bus: new MemoryEventBus() },
                  { accountId, workspaceId, session: session as never, subjectId: "terminal" },
                  async () => "unreachable",
                );
          await attempt.catch(() => undefined);
        }
      }
    } finally {
      spawner.mockRestore();
    }
    // At a cap of 0 both paths make the standard box; below the cap, large.
    expect(spawned).toEqual(["standard", "standard", "large", "large"]);
  }, 60_000);

  test("{groupId} explicit join (I13/OD-S5) ⇒ same group as the sibling", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const bus = new MemoryEventBus();
    // Manager spawns A (top-level, its own group), reads A.sandboxGroupId, then
    // fans B into A's group via the explicit {groupId} join.
    const a = await createSessionForRequest(deps(bus), grant(accountId, workspaceId), workspaceId, {
      initialMessage: "a",
      sandbox: "new",
    });
    const b = await createSessionForRequest(deps(bus), grant(accountId, workspaceId), workspaceId, {
      initialMessage: "b",
      sandbox: { groupId: a.sandboxGroupId },
    });
    expect(b.sandboxGroupId).toBe(a.sandboxGroupId);
  }, 60_000);

  test("a worker-signed child freezes its narrowed parent's effective first-party permissions", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const bus = new MemoryEventBus();
    const parent = await createSessionForRequest(
      deps(bus),
      grant(accountId, workspaceId),
      workspaceId,
      {
        initialMessage: "narrow manager",
        firstPartyMcpPermissions: ["sessions:create", "sessions:read"],
      },
    );

    const child = await createSessionForRequest(
      deps(bus),
      grant(accountId, workspaceId, parent.id),
      workspaceId,
      { initialMessage: "inherit without widening" },
    );
    expect(child.firstPartyMcpPermissions).toEqual(["sessions:create", "sessions:read"]);

    // Even an internally inconsistent grant carrying a wider permission cannot
    // use the signed parent id to exceed the parent's durable effective grant.
    await expect(
      createSessionForRequest(
        deps(bus),
        {
          ...grant(accountId, workspaceId, parent.id),
          permissions: ["sessions:create", "sessions:read", "sessions:control"],
        },
        workspaceId,
        {
          initialMessage: "attempted wider child",
          firstPartyMcpPermissions: ["sessions:create", "sessions:control"],
        },
      ),
    ).rejects.toThrow(/only narrow the parent session grant/);
  }, 60_000);

  test("top-level omission retains capability-first runtime defaults", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const session = await createSessionForRequest(
      deps(new MemoryEventBus()),
      grant(accountId, workspaceId),
      workspaceId,
      { initialMessage: "top-level defaults" },
    );
    expect(session.firstPartyMcpPermissions).toBeNull();
  }, 60_000);

  test("cross-workspace {groupId} join ⇒ 404 (the mandatory-workspaceId boundary, stress e)", async () => {
    if (!available) return;
    const ws1 = await freshWorkspace();
    const ws2 = await freshWorkspace();
    const bus = new MemoryEventBus();
    // A lives in ws1.
    const a = await createSessionForRequest(
      deps(bus),
      grant(ws1.accountId, ws1.workspaceId),
      ws1.workspaceId,
      {
        initialMessage: "a",
      },
    );
    // A caller in ws2 tries to join A's group by uuid → the RLS-scoped
    // getAnySessionInGroup returns null → 404. The group uuid is NOT an access
    // boundary; the workspace filter is.
    await expect(
      createSessionForRequest(deps(bus), grant(ws2.accountId, ws2.workspaceId), ws2.workspaceId, {
        initialMessage: "b",
        sandbox: { groupId: a.sandboxGroupId },
      }),
    ).rejects.toMatchObject({ status: 404 });
  }, 60_000);

  test("a shared spawn fans into ONE lease row (refcount across sessions)", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const bus = new MemoryEventBus();
    const a = await createSessionForRequest(deps(bus), grant(accountId, workspaceId), workspaceId, {
      initialMessage: "founder",
    });
    const b = await createSessionForRequest(
      deps(bus),
      grant(accountId, workspaceId, a.id),
      workspaceId,
      {
        initialMessage: "spawned",
      },
    );
    expect(b.sandboxGroupId).toBe(a.sandboxGroupId);

    // Both sessions acquire a holder on the GROUP lease (kind 'viewer' here just
    // to exercise the fan-in without an establish). Refcount counts BOTH.
    await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      accountId,
      workspaceId,
      sandboxGroupId: a.sandboxGroupId,
      kind: "viewer",
      holderId: "h-a",
      subjectId: a.id,
      backend: "none",
      leaseTtlMs: 5_000,
    });
    await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      accountId,
      workspaceId,
      sandboxGroupId: b.sandboxGroupId,
      kind: "viewer",
      holderId: "h-b",
      subjectId: b.id,
      backend: "none",
      leaseTtlMs: 5_000,
    });
    const [rowCount] = await admin<{ n: number }[]>`
      select count(*)::int as n from sandbox_leases
      where workspace_id = ${workspaceId} and sandbox_group_id = ${a.sandboxGroupId}`;
    expect(rowCount!.n).toBe(1);
    const lease = await readLease(db, workspaceId, a.sandboxGroupId);
    expect(lease?.refcount).toBe(2);
  }, 60_000);
});

// Seed a real local WARM lease (cold->warming, provider establish, serialized
// resume state, then commit), then remove only its modern recovery projection to
// model a legacy warm row. The viewer ATTACHED path must prove provider existence
// and command readiness rather than trusting either `warm` or a provider id.
async function seedWarmBox(
  accountId: string,
  workspaceId: string,
): Promise<{
  sandboxGroupId: string;
  leaseEpoch: number;
  sessionId: string;
  established: EstablishedSandboxSession;
}> {
  const session = await createSession(db, {
    accountId,
    workspaceId,
    initialMessage: "warm",
    resources: [],
    metadata: {},
    model: "m",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "local",
  });
  const sandboxGroupId = session.sandboxGroupId;
  // Spawner acquires (cold->warming), then commit warm with a (null) envelope.
  const acquired = await acquireLease(db, {
    computePolicy: "unbounded_test_fixture",
    accountId,
    workspaceId,
    sandboxGroupId,
    kind: "turn",
    holderId: "seed-turn",
    subjectId: session.id,
    backend: "local",
    leaseTtlMs: 5_000,
  });
  expect(acquired.role).toBe("spawner");
  const established = await establishSandboxSessionFromEnvelope(localDeploymentSettings, null, {
    sessionId: session.id,
    recovery: "create-or-restore",
    admission: admitSandboxCreate(TEST_SANDBOX_CREATE_ADMISSION),
    backendOverride: "local",
  });
  seededLocalBoxes.push(established);
  const resumeState = await serializeEstablishedSandboxEnvelope(established);
  const committed = await commitWarmingToWarm(db, {
    accountId,
    workspaceId,
    sandboxGroupId,
    expectedEpoch: acquired.lease.leaseEpoch,
    instanceId: established.instanceId,
    dataPlaneUrl: null,
    resumeBackendId: established.backendId,
    resumeState,
    leaseTtlMs: 5_000,
  });
  expect(committed.committed).toBe(true);
  await admin`update sandbox_leases
    set resume_state = resume_state - 'opengeniRecovery'
    where workspace_id = ${workspaceId} and sandbox_group_id = ${sandboxGroupId}`;
  // Drop the seed turn holder so the box is warm with NO turn — a viewer-only
  // candidate for draining once no viewer holds it.
  // (Use release via a fresh acquire/release would re-warm; instead delete the
  // holder directly so refcount goes to 0 but we keep it warm for the attach.)
  await admin`delete from sandbox_lease_holders where lease_id = (
    select id from sandbox_leases where workspace_id = ${workspaceId} and sandbox_group_id = ${sandboxGroupId})
    and kind = 'turn' and holder_id = 'seed-turn'`;
  await admin`update sandbox_leases set refcount = 0, turn_holders = 0
    where workspace_id = ${workspaceId} and sandbox_group_id = ${sandboxGroupId}`;
  return {
    sandboxGroupId,
    leaseEpoch: committed.lease!.leaseEpoch,
    sessionId: session.id,
    established,
  };
}

async function closeSeedBox(established: EstablishedSandboxSession): Promise<void> {
  const session = established.session as { close?: () => Promise<void>; closed?: boolean };
  if (session.close && !session.closed) await session.close().catch(() => undefined);
}

describe("P1.4 API-direct viewer-holder lifecycle (real lease + reaper)", () => {
  test("attached Channel-A path with instance_id but null resume_state fails closed and preserves the keeper", async () => {
    if (!available) return;
    const localSettings = testSettings({
      sandboxBackend: "local",
      sandboxOwnershipEnabled: true,
      sandboxLeaseTtlMs: 5_000,
      sandboxIdleGraceMs: 500,
    });
    const { accountId, workspaceId } = await freshWorkspace();
    const session = await createSession(db, {
      accountId,
      workspaceId,
      initialMessage: "channel-a null resume",
      resources: [],
      metadata: {},
      model: "m",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "local",
    });
    const acquired = await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      accountId,
      workspaceId,
      sandboxGroupId: session.sandboxGroupId,
      kind: "turn",
      holderId: "channel-a-keeper",
      subjectId: session.id,
      backend: "local",
      leaseTtlMs: localSettings.sandboxLeaseTtlMs,
    });
    expect(acquired.role).toBe("spawner");
    const committed = await commitWarmingToWarm(db, {
      accountId,
      workspaceId,
      sandboxGroupId: session.sandboxGroupId,
      expectedEpoch: acquired.lease.leaseEpoch,
      instanceId: "channel-a-box-null-resume",
      resumeBackendId: "unix_local",
      resumeState: null,
      leaseTtlMs: localSettings.sandboxLeaseTtlMs,
    });
    expect(committed.committed).toBe(true);

    let caught: unknown;
    try {
      await withChannelA(
        { db, settings: localSettings, bus: new MemoryEventBus() },
        {
          accountId,
          workspaceId,
          session: session as never,
          subjectId: "channel-a-test",
        },
        async () => "unreachable",
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SandboxResumeStateUnavailableError);
    const after = await readLease(db, workspaceId, session.sandboxGroupId);
    expect(after).toMatchObject({
      liveness: "warm",
      refcount: 1,
      turnHolders: 1,
      viewerHolders: 0,
      leaseEpoch: committed.lease!.leaseEpoch,
      instanceId: "channel-a-box-null-resume",
    });
    const [keeper] = await admin<{ holder_id: string }[]>`
      select holder_id from sandbox_lease_holders
      where lease_id = ${committed.lease!.id}`;
    expect(keeper?.holder_id).toBe("channel-a-keeper");
  }, 60_000);

  test("a Channel-A request joining a box still starting waits for its start instead of refusing it", async () => {
    if (!available) return;
    const localSettings = testSettings({
      sandboxBackend: "local",
      sandboxOwnershipEnabled: true,
      sandboxLeaseTtlMs: 5_000,
      sandboxIdleGraceMs: 500,
    });
    const { accountId, workspaceId } = await freshWorkspace();
    const session = await createSession(db, {
      accountId,
      workspaceId,
      initialMessage: "channel-a joins a warming box",
      resources: [],
      metadata: {},
      model: "m",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "local",
    });
    // A fresh chat's first turn is still bringing its sandbox up.
    const acquired = await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      accountId,
      workspaceId,
      sandboxGroupId: session.sandboxGroupId,
      kind: "turn",
      holderId: "channel-a-first-turn",
      subjectId: session.id,
      backend: "local",
      leaseTtlMs: localSettings.sandboxLeaseTtlMs,
    });
    expect(acquired.role).toBe("spawner");

    // Its first Browser or Computer open arrives meanwhile.
    const request = withChannelA(
      { db, settings: localSettings, bus: new MemoryEventBus() },
      {
        accountId,
        workspaceId,
        session: session as never,
        subjectId: "channel-a-test",
      },
      async () => "unreachable",
    ).then(
      () => null,
      (error: unknown) => error,
    );
    await Bun.sleep(800);
    expect(await readLease(db, workspaceId, session.sandboxGroupId)).toMatchObject({
      liveness: "warming",
      refcount: 2,
    });
    // The turn's start commits. With no resume state recorded the request
    // then fails on that, past the lease check it used to fail at.
    const committed = await commitWarmingToWarm(db, {
      accountId,
      workspaceId,
      sandboxGroupId: session.sandboxGroupId,
      expectedEpoch: acquired.lease.leaseEpoch,
      instanceId: "channel-a-box-warming",
      resumeBackendId: "unix_local",
      resumeState: null,
      leaseTtlMs: localSettings.sandboxLeaseTtlMs,
    });
    expect(committed.committed).toBe(true);
    expect(await request).toBeInstanceOf(SandboxResumeStateUnavailableError);
  }, 60_000);

  test("a viewer holder keeps a WARM box alive with NO turn running; the reaper does NOT terminate it", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { sandboxGroupId, sessionId } = await seedWarmBox(accountId, workspaceId);
    const session = await getSession(db, workspaceId, sessionId);
    expect(session).toBeTruthy();
    const legacy = await readLease(db, workspaceId, sandboxGroupId);
    expect(legacy?.liveness).toBe("warm");
    expect(legacy?.recovery.provider.status).toBe("unknown");
    expect(legacy?.recovery.workspace.status).toBe("unknown");

    const attached = await attachViewer(
      { db, settings: localDeploymentSettings },
      {
        accountId,
        workspaceId,
        session: session!,
      },
    );
    expect(attached.liveness).toBe("warm");
    const lease0 = await readLease(db, workspaceId, sandboxGroupId);
    expect(lease0?.viewerHolders).toBe(1);
    expect(lease0?.turnHolders).toBe(0);
    expect(lease0?.leaseEpoch).toBe(legacy?.leaseEpoch);
    expect(lease0?.recovery).toMatchObject({
      provider: { status: "exists", instanceId: legacy?.instanceId },
      restore: { status: "not_required" },
      workspace: { status: "ready", verifiedRevision: null },
    });

    // Refresh the viewer holder so its heartbeat stays fresh across the sweep,
    // then run the reaper. With a live viewer holder the box must NOT drain.
    await heartbeatSessionViewer(
      { db, settings: localDeploymentSettings },
      {
        accountId,
        workspaceId,
        sessionId,
        viewerId: attached.viewerId,
        expectedEpoch: attached.leaseEpoch,
      },
    );
    const swept = await reapStaleLeaseHolders(db, {
      workspaceId,
      viewerHolderTtlMs: settings.sandboxViewerHolderTtlMs,
      idleGraceMs: settings.sandboxIdleGraceMs,
    });
    expect(swept.drained.length).toBe(0);
    const lease1 = await readLease(db, workspaceId, sandboxGroupId);
    expect(lease1?.liveness).toBe("warm");
    expect(lease1?.viewerHolders).toBe(1);
  }, 60_000);

  test("a warm-cap viewer receives the typed limit response and cannot re-arm until a fresh evaluation clears the gate", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { sandboxGroupId, sessionId } = await seedWarmBox(accountId, workspaceId);
    const session = await getSession(db, workspaceId, sessionId);
    const capEventKey = `viewer-warm-cap:${crypto.randomUUID()}`;
    await admin`INSERT INTO usage_events(account_id,workspace_id,event_type,quantity,unit,idempotency_key,occurred_at)
      VALUES(${accountId},${workspaceId},'sandbox.warm_seconds',10,'seconds',${capEventKey},now())`;

    await forceDrainOverLimitViewerOnlyBoxes(db, {
      workspaceId,
      enforceBalance: false,
      maxWarmSecondsPerWorkspace: 5,
      idleGraceMs: settings.sandboxIdleGraceMs,
    });

    let blocked: unknown;
    try {
      await attachViewer(
        { db, settings: localDeploymentSettings },
        { accountId, workspaceId, session: session! },
      );
    } catch (error) {
      blocked = error;
    }
    expect(blocked).toBeInstanceOf(HTTPException);
    expect((blocked as HTTPException).status).toBe(429);
    expect((blocked as Error).message).toContain("warm allowance exhausted");
    // The allowance is monthly: no near retry time is named.
    expect((blocked as ApiHttpError).details).toEqual({ viewerRefusal: "warm_allowance" });
    expect((blocked as ApiHttpError).retryable).toBe(false);
    expect(apiErrorRetryAfterSeconds(blocked)).toBeNull();
    expect(await readLease(db, workspaceId, sandboxGroupId)).toMatchObject({
      liveness: "draining",
      refcount: 0,
      viewerHolders: 0,
    });

    await admin`DELETE FROM usage_events WHERE idempotency_key=${capEventKey}`;
    await forceDrainOverLimitViewerOnlyBoxes(db, {
      workspaceId,
      enforceBalance: false,
      maxWarmSecondsPerWorkspace: 5,
      idleGraceMs: settings.sandboxIdleGraceMs,
    });
    const attached = await attachViewer(
      { db, settings: localDeploymentSettings },
      { accountId, workspaceId, session: session! },
    );
    expect(attached.liveness).toBe("warm");
    expect(await readLease(db, workspaceId, sandboxGroupId)).toMatchObject({
      liveness: "warm",
      refcount: 1,
      viewerHolders: 1,
    });
  }, 60_000);

  test("an exhausted warm allowance detaches an already attached viewer so its task-less box drains", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { sandboxGroupId, sessionId } = await seedWarmBox(accountId, workspaceId);
    const session = await getSession(db, workspaceId, sessionId);
    const attached = await attachViewer(
      { db, settings: localDeploymentSettings },
      { accountId, workspaceId, session: session! },
    );
    const capEventKey = `viewer-warm-cap:${crypto.randomUUID()}`;
    await admin`INSERT INTO usage_events(account_id,workspace_id,event_type,quantity,unit,idempotency_key,occurred_at)
      VALUES(${accountId},${workspaceId},'sandbox.warm_seconds',10,'seconds',${capEventKey},now())`;
    await forceDrainOverLimitViewerOnlyBoxes(db, {
      workspaceId,
      enforceBalance: false,
      maxWarmSecondsPerWorkspace: 5,
      idleGraceMs: settings.sandboxIdleGraceMs,
    });
    // The force drain alone spares the attached viewer; its next heartbeat ends it.
    expect((await readLease(db, workspaceId, sandboxGroupId))?.viewerHolders).toBe(1);

    const alive = await heartbeatSessionViewer(
      { db, settings: localDeploymentSettings },
      {
        accountId,
        workspaceId,
        sessionId,
        viewerId: attached.viewerId,
        expectedEpoch: attached.leaseEpoch,
      },
    );
    expect(alive).toBe(false);
    expect(await readLease(db, workspaceId, sandboxGroupId)).toMatchObject({
      liveness: "draining",
      refcount: 0,
      viewerHolders: 0,
    });
  }, 60_000);

  test("a viewer that would keep one box too many warm without a task receives 429", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const first = await seedWarmBox(accountId, workspaceId);
    const second = await seedWarmBox(accountId, workspaceId);
    const limited = testSettings({
      ...localDeploymentSettings,
      sandboxMaxViewerOnlyBoxesPerWorkspace: 1,
    });
    const firstSession = await getSession(db, workspaceId, first.sessionId);
    const secondSession = await getSession(db, workspaceId, second.sessionId);
    expect(
      (
        await attachViewer(
          { db, settings: limited },
          { accountId, workspaceId, session: firstSession! },
        )
      ).liveness,
    ).toBe("warm");

    let blocked: unknown;
    try {
      await attachViewer(
        { db, settings: limited },
        { accountId, workspaceId, session: secondSession! },
      );
    } catch (error) {
      blocked = error;
    }
    expect(blocked).toBeInstanceOf(HTTPException);
    expect((blocked as HTTPException).status).toBe(429);
    expect((blocked as Error).message).toContain("no task");
    // Clients branch on the machine-readable refusal, not the message. A slot
    // can free, so the refusal names when to retry (sent as Retry-After).
    expect((blocked as { details?: unknown }).details).toEqual({
      viewerRefusal: "computer_limit",
      retryAfterSeconds: 60,
    });
    expect((blocked as ApiHttpError).retryable).toBe(true);
    expect(apiErrorRetryAfterSeconds(blocked)).toBe(60);
    expect((await readLease(db, workspaceId, second.sandboxGroupId))?.viewerHolders).toBe(0);
  }, 60_000);

  test("viewer refusals name a retry time only when a wait can lift them, like the sandbox route", () => {
    // The organization's running-box limit frees when a box stops.
    const running = viewerAdmissionRefusal(
      new SandboxOrganizationBoxLimitError("w", "g", 1, "running"),
    ) as ApiHttpError;
    expect(running.status).toBe(429);
    expect(running.retryable).toBe(true);
    expect(running.details).toEqual({ viewerRefusal: "computer_limit", retryAfterSeconds: 60 });
    expect(apiErrorRetryAfterSeconds(running)).toBe(60);
    // A young organization's first-day bound names when it lifts.
    const liftsAt = new Date(Date.now() + 3_600_000);
    const young = viewerAdmissionRefusal(
      new SandboxOrganizationBoxLimitError("w", "g", 7200, "young_box_time", liftsAt),
    ) as ApiHttpError;
    expect(young.retryable).toBe(true);
    expect(apiErrorRetryAfterSeconds(young)).toBeGreaterThanOrEqual(3_590);
    // Refusals only the person can lift name no retry time and are not retryable.
    for (const refusal of [
      viewerAdmissionRefusal(new SandboxOrganizationBoxLimitError("w", "g", 600, "young_turnless")),
      viewerAdmissionRefusal(new SandboxOrganizationBoxLimitError("w", "g", 0, "card_required")),
      viewerAdmissionRefusal(new SandboxViewerAdmissionBlockedError("w", "g", "warm_cap")),
      viewerAdmissionRefusal(new SandboxViewerAdmissionBlockedError("w", "g", "viewer_idle")),
    ] as ApiHttpError[]) {
      expect(refusal.status).toBe(429);
      expect(refusal.retryable).toBe(false);
      expect(refusal.details?.retryAfterSeconds).toBeUndefined();
      expect(apiErrorRetryAfterSeconds(refusal)).toBeNull();
    }
    expect(
      (
        viewerAdmissionRefusal(
          new SandboxViewerAdmissionBlockedError("w", "g", "warm_cap"),
        ) as ApiHttpError
      ).details,
    ).toEqual({ viewerRefusal: "warm_allowance" });
    expect(viewerAdmissionRefusal(new Error("other"))).toBeNull();
  });

  test("a live viewer heartbeat is one transaction with the same answers", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { sandboxGroupId, sessionId } = await seedWarmBox(accountId, workspaceId);
    const session = await getSession(db, workspaceId, sessionId);
    const services = { db, settings: localDeploymentSettings };
    const attached = await attachViewer(services, { accountId, workspaceId, session: session! });
    const beat = { accountId, workspaceId, sessionId, viewerId: attached.viewerId };
    const transactions = spyOn(db, "transaction");
    try {
      // The route's heartbeat: session lookup, holder touch and lease renewal
      // share one transaction (before: session read, heartbeat, lease reread).
      expect(
        await heartbeatSessionViewer(services, { ...beat, expectedEpoch: attached.leaseEpoch }),
      ).toBe(true);
      expect(transactions).toHaveBeenCalledTimes(1);
    } finally {
      transactions.mockRestore();
    }
    // The same answers: a stale epoch or an unknown viewer is not alive, and a
    // session outside the workspace is the route's 404.
    expect(
      await heartbeatSessionViewer(services, { ...beat, expectedEpoch: attached.leaseEpoch + 1 }),
    ).toBe(false);
    expect(
      await heartbeatSessionViewer(services, {
        ...beat,
        viewerId: crypto.randomUUID(),
        expectedEpoch: attached.leaseEpoch,
      }),
    ).toBe(false);
    expect(
      await heartbeatSessionViewer(services, {
        ...beat,
        sessionId: crypto.randomUUID(),
        expectedEpoch: attached.leaseEpoch,
      }),
    ).toBeNull();
    const other = await freshWorkspace();
    expect(
      await heartbeatSessionViewer(services, {
        ...beat,
        accountId: other.accountId,
        workspaceId: other.workspaceId,
        expectedEpoch: attached.leaseEpoch,
      }),
    ).toBeNull();
    expect(await readLease(db, workspaceId, sandboxGroupId)).toMatchObject({
      liveness: "warm",
      viewerHolders: 1,
    });
    await detachViewer(services, {
      accountId,
      workspaceId,
      sandboxGroupId,
      viewerId: attached.viewerId,
    });
  }, 60_000);

  test("an attach waiting on a box still starting sees it ready within one quick poll", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const created = await createSession(db, {
      accountId,
      workspaceId,
      initialMessage: "warming",
      resources: [],
      metadata: {},
      model: "m",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "local",
    });
    const spawner = await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      accountId,
      workspaceId,
      sandboxGroupId: created.sandboxGroupId,
      kind: "turn",
      holderId: "warming-turn",
      subjectId: created.id,
      backend: "local",
      leaseTtlMs: 60_000,
    });
    expect(spawner.role).toBe("spawner");
    const session = await getSession(db, workspaceId, created.id);
    // Every lease read the waiting attach makes, by when it started.
    const readStarts: number[] = [];
    const transaction = db.transaction.bind(db);
    const reads = spyOn(db, "transaction").mockImplementation(((...args: unknown[]) => {
      readStarts.push(Date.now());
      return (transaction as (...inner: unknown[]) => unknown)(...args);
    }) as typeof db.transaction);
    const attachStartedAt = Date.now();
    const attach = attachViewer(
      { db, settings: localDeploymentSettings },
      { accountId, workspaceId, session: session! },
    );
    let committedAt = 0;
    let readsBeforeCommit = 0;
    try {
      // The sibling spawner brings a real box up and commits it 2 s in, the
      // p90 box start, while the attach keeps waiting.
      const established = await establishSandboxSessionFromEnvelope(localDeploymentSettings, null, {
        sessionId: created.id,
        recovery: "create-or-restore",
        admission: admitSandboxCreate(TEST_SANDBOX_CREATE_ADMISSION),
        backendOverride: "local",
      });
      seededLocalBoxes.push(established);
      const resumeState = await serializeEstablishedSandboxEnvelope(established);
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, attachStartedAt + 2_000 - Date.now())),
      );
      readsBeforeCommit = readStarts.length;
      const committed = await commitWarmingToWarm(db, {
        accountId,
        workspaceId,
        sandboxGroupId: created.sandboxGroupId,
        expectedEpoch: spawner.lease.leaseEpoch,
        instanceId: established.instanceId,
        dataPlaneUrl: null,
        resumeBackendId: established.backendId,
        resumeState,
        leaseTtlMs: 60_000,
      });
      committedAt = Date.now();
      expect(committed.committed).toBe(true);
      const attached = await attach;
      expect(attached.liveness).toBe("warm");
      await detachViewer(
        { db, settings: localDeploymentSettings },
        {
          accountId,
          workspaceId,
          sandboxGroupId: created.sandboxGroupId,
          viewerId: attached.viewerId,
        },
      );
    } finally {
      reads.mockRestore();
      await attach.catch(() => undefined);
    }
    // The read that saw it warm started within one 100 ms poll of the commit
    // (plus timer slack); a doubling backoff would have read it about 1 s late.
    const observedAt = readStarts.find((startedAt) => startedAt >= committedAt);
    expect(observedAt).toBeDefined();
    expect(observedAt! - committedAt).toBeLessThanOrEqual(150);
    // Before the commit it read at the quick interval, about every 100 ms.
    expect(readsBeforeCommit).toBeGreaterThanOrEqual(12);
  }, 60_000);

  test("a file or terminal operation joining a starting box sees it ready within one quick poll", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const created = await createSession(db, {
      accountId,
      workspaceId,
      initialMessage: "warming",
      resources: [],
      metadata: {},
      model: "m",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "local",
    });
    const spawner = await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      accountId,
      workspaceId,
      sandboxGroupId: created.sandboxGroupId,
      kind: "turn",
      holderId: "warming-turn",
      subjectId: created.id,
      backend: "local",
      leaseTtlMs: 60_000,
    });
    expect(spawner.role).toBe("spawner");
    // The operation path's wait, with its own intervals.
    const waiting = waitWhileLeaseWarming(db, workspaceId, created.sandboxGroupId, {
      timeoutMs: 30_000,
      pollMs: WARMING_POLL_INTERVAL_MS,
      maxPollMs: WARMING_POLL_MAX_INTERVAL_MS,
    });
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const committed = await commitWarmingToWarm(db, {
      accountId,
      workspaceId,
      sandboxGroupId: created.sandboxGroupId,
      expectedEpoch: spawner.lease.leaseEpoch,
      instanceId: "ops-wait-box",
      resumeBackendId: "unix_local",
      resumeState: null,
      leaseTtlMs: 60_000,
    });
    const committedAt = Date.now();
    expect(committed.committed).toBe(true);
    const seen = await waiting;
    // Seen within one 250 ms poll of the commit (plus timer and read slack).
    expect(Date.now() - committedAt).toBeLessThanOrEqual(300);
    expect(seen?.liveness).toBe("warm");
  }, 60_000);

  test("an attach waiting on a box still starting stops when its request goes", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const created = await createSession(db, {
      accountId,
      workspaceId,
      initialMessage: "warming",
      resources: [],
      metadata: {},
      model: "m",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "local",
    });
    // Another spawner holds the box at warming and never commits.
    const spawner = await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      accountId,
      workspaceId,
      sandboxGroupId: created.sandboxGroupId,
      kind: "turn",
      holderId: "warming-turn",
      subjectId: created.id,
      backend: "local",
      leaseTtlMs: 60_000,
    });
    expect(spawner.role).toBe("spawner");
    const session = await getSession(db, workspaceId, created.id);
    const request = new AbortController();
    const reads = spyOn(db, "transaction");
    const attach = attachViewer(
      { db, settings: localDeploymentSettings },
      { accountId, workspaceId, session: session!, waitSignal: request.signal },
    ).catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const readsWhileWaiting = reads.mock.calls.length;
    const abortedAt = Date.now();
    request.abort(new Error("client went away"));
    const outcome = await attach;
    const settledMs = Date.now() - abortedAt;
    await new Promise((resolve) => setTimeout(resolve, 300));
    const readsAfterAbort = reads.mock.calls.length;
    reads.mockRestore();
    // It was still waiting at the quick interval; before, those reads went on
    // for the whole warming timeout after the request had gone.
    expect(readsWhileWaiting).toBeGreaterThan(3);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toBe("client went away");
    expect(settledMs).toBeLessThan(1_000);
    // The abort released the holder (one release transaction), then no reads.
    expect(readsAfterAbort - readsWhileWaiting).toBeLessThanOrEqual(2);
    expect((await readLease(db, workspaceId, created.sandboxGroupId))?.viewerHolders).toBe(0);
  }, 60_000);

  test("a caller that goes away while its attach cold-starts the box holds no viewer", async () => {
    if (!available) return;
    const delegationSecret = "abandoned-attach-delegation-secret";
    const routeSettings = testSettings({
      ...localDeploymentSettings,
      productAccessMode: "managed",
      delegationSecret,
    });
    const app = new Hono();
    registerSessionRoutes(app, {
      settings: routeSettings,
      db,
      bus: new MemoryEventBus(),
      workflowClient: stubWorkflowClient(),
      githubStateSecret: "x",
      objectStorage: null,
      documentIndexer: { indexDocument: async () => {} },
      getDocumentServices: () => ({}) as never,
    } as unknown as ApiRouteDeps);
    const { accountId, workspaceId } = await freshWorkspace();
    const created = await createSession(db, {
      accountId,
      workspaceId,
      initialMessage: "cold attach",
      resources: [],
      metadata: {},
      model: "m",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "local",
    });
    const token = await signDelegatedAccessToken(delegationSecret, {
      accountId,
      workspaceId,
      subjectId: "file-writer",
      permissions: ["files:write"],
      principalKind: "human_session",
      exp: Math.floor(Date.now() / 1000) + 3_600,
    });
    // Disconnect after this viewer has won the cold start but before it can
    // learn its id. A timer can fire after a fast attach has already sent 201.
    const request = new AbortController();
    const establish = rematerialize.establishApiSandboxSpawner;
    const held: LeaseSnapshot[] = [];
    const spawner = spyOn(rematerialize, "establishApiSandboxSpawner").mockImplementation(
      async (input) => {
        held.push(input.acquiredLease);
        const starting = establish(input);
        request.abort(new Error("client went away"));
        const result = await starting;
        seededLocalBoxes.push(result.established);
        held.push(result.lease);
        return result;
      },
    );
    let response: Response;
    try {
      response = await app.request(
        new Request(`http://x/v1/workspaces/${workspaceId}/sessions/${created.id}/viewers`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ desktop: false, terminal: false, files: true }),
          signal: request.signal,
        }),
      );
    } finally {
      spawner.mockRestore();
    }
    // A 499 on an early error must not pass for a completed cold start.
    expect(held).toMatchObject([
      { liveness: "warming", viewerHolders: 1, refcount: 1 },
      { liveness: "warm", viewerHolders: 1, refcount: 1 },
    ]);
    // The client-gone convention, and the holder it can never detach is released.
    expect(response.status).toBe(499);
    expect(response.body).toBeNull();
    const lease = await readLease(db, workspaceId, created.sandboxGroupId);
    // With no holder left the box is stopping, not kept warm for the 90 s
    // viewer timeout (before: warm, one viewer held).
    expect(lease).toMatchObject({ viewerHolders: 0, refcount: 0 });
    expect(["draining", "cold"]).toContain(lease!.liveness);
  }, 60_000);

  test("the person-facing attach reports the idle window and the heartbeat records reported interaction", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { sandboxGroupId, sessionId } = await seedWarmBox(accountId, workspaceId);
    const session = await getSession(db, workspaceId, sessionId);
    const idleSettings = testSettings({
      ...localDeploymentSettings,
      sandboxViewerIdleDrainMs: 1_800_000,
    });

    // Joining the warm box is allowed and advertises the idle window.
    const attached = await attachViewer(
      { db, settings: idleSettings },
      { accountId, workspaceId, session: session!, interactionAgeMs: 1_000 },
    );
    expect(attached.liveness).toBe("warm");
    expect(attached.viewerIdleDrainMs).toBe(1_800_000);

    // The heartbeat records the interaction the client reports.
    const alive = await heartbeatSessionViewer(
      { db, settings: idleSettings },
      {
        accountId,
        workspaceId,
        sessionId,
        viewerId: attached.viewerId,
        expectedEpoch: attached.leaseEpoch,
        interactionAgeMs: 4_000,
      },
    );
    expect(alive).toBe(true);
    const [holder] = await admin<{ age_ms: number }[]>`
      select (extract(epoch from now() - holder.last_interaction_at) * 1000)::int as age_ms
      from sandbox_lease_holders holder
      join sandbox_leases lease on lease.id = holder.lease_id
      where lease.workspace_id = ${workspaceId} and lease.sandbox_group_id = ${sandboxGroupId}
        and holder.kind = 'viewer'`;
    // The attach reported 1 s ago, the heartbeat 4 s ago: the newest is kept.
    expect(holder!.age_ms).toBeGreaterThanOrEqual(500);
    expect(holder!.age_ms).toBeLessThan(60_000);
  }, 60_000);

  test("fleet readiness returns a live viewer hold until its route owner releases it", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { sandboxGroupId, sessionId } = await seedWarmBox(accountId, workspaceId);
    const session = await getSession(db, workspaceId, sessionId);
    const readinessSubject = `user:fleet-${crypto.randomUUID()}`;
    const hold = await ensureSessionGroupReady(
      { db, settings: localDeploymentSettings },
      { accountId, workspaceId, session: session!, subjectId: readinessSubject },
    );

    expect(hold.lease.liveness).toBe("warm");
    // 0282: the fleet readiness attach records the driving subject on its
    // viewer holder, so its materialization/audit lane never masks the human
    // behind the service sentinel.
    const [holder] = await admin<Array<{ viewer_subject_id: string | null }>>`
      select viewer_subject_id from sandbox_lease_holders
      where workspace_id = ${workspaceId} and kind = 'viewer'
      order by last_heartbeat_at desc limit 1`;
    expect(holder?.viewer_subject_id).toBe(readinessSubject);
    const held = await readLease(db, workspaceId, sandboxGroupId);
    expect(held).toMatchObject({
      liveness: "warm",
      viewerHolders: 1,
      refcount: 1,
      recovery: { provider: { status: "exists" }, workspace: { status: "ready" } },
    });

    await hold.release();
    await hold.release();
    const released = await readLease(db, workspaceId, sandboxGroupId);
    expect(released).toMatchObject({ liveness: "draining", viewerHolders: 0, refcount: 0 });
  }, 60_000);

  test("machine-home readiness attaches the deployment-managed group backend", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { sandboxGroupId, sessionId } = await seedWarmBox(accountId, workspaceId);
    await admin`
      update sessions
      set sandbox_backend = 'selfhosted', sandbox_os = 'macos'
      where workspace_id = ${workspaceId} and id = ${sessionId}
    `;
    const session = await getSession(db, workspaceId, sessionId);
    const managedSettings = testSettings({
      ...settings,
      sandboxBackend: "local",
      sandboxOwnershipEnabled: true,
    });

    const hold = await ensureSessionGroupReady(
      { db, settings: managedSettings },
      { accountId, workspaceId, session: session! },
    );
    expect(hold.lease).toMatchObject({
      sandboxGroupId,
      backend: "local",
      liveness: "warm",
      viewerHolders: 1,
    });

    await hold.release();
  }, 60_000);

  test("a machine-home session reaches a controller on its managed box while a machine is selected", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { sandboxGroupId, sessionId } = await seedWarmBox(accountId, workspaceId);
    const enrollment = await createEnrollment(db, {
      accountId,
      workspaceId,
      pubkey: `ed25519:${crypto.randomUUID()}`,
      exposure: "whole-machine",
      hasDisplay: true,
      allowScreenControl: true,
      os: "linux",
      arch: "x86_64",
    });
    const machine = await createSandbox(db, {
      accountId,
      workspaceId,
      kind: "selfhosted",
      name: "selected-machine",
      enrollmentId: enrollment.id,
    });
    // The session's home is a machine; a browser was started on its managed
    // group box, then the session selected a Connected Machine (offline here).
    await admin`
      update sessions
      set sandbox_backend = 'selfhosted', active_sandbox_id = ${machine.id},
        active_epoch = active_epoch + 1
      where workspace_id = ${workspaceId} and id = ${sessionId}
    `;
    const session = await getSession(db, workspaceId, sessionId);
    const box = await readLease(db, workspaceId, sandboxGroupId);
    expect(box?.instanceId).toBeTruthy();
    const run = async (managedHome: boolean) =>
      await withChannelA(
        { db, settings: localDeploymentSettings, bus: new MemoryEventBus() },
        {
          accountId,
          workspaceId,
          session: session!,
          subjectId: "browser",
          operation: "browser.control",
          ...(managedHome ? { managedHome: true } : {}),
        },
        async (handle) => handle.lease?.instanceId ?? null,
      );

    // Ordinary operations follow the selected machine.
    await expect(run(false)).rejects.toThrow();
    // A controller placed on the managed box still reaches that exact box.
    expect(await run(true)).toBe(box!.instanceId);
  }, 60_000);

  test("releasing the viewer → the reaper drains the box (liveness = turn OR viewer)", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { sandboxGroupId, sessionId } = await seedWarmBox(accountId, workspaceId);
    const session = await getSession(db, workspaceId, sessionId);
    const attached = await attachViewer(
      { db, settings: localDeploymentSettings },
      { accountId, workspaceId, session: session! },
    );

    // Detach the viewer → refcount 0, warm->draining (guarded turn_holders=0).
    const released = await detachViewer(
      { db, settings: localDeploymentSettings },
      {
        accountId,
        workspaceId,
        sandboxGroupId,
        viewerId: attached.viewerId,
      },
    );
    expect(released?.liveness).toBe("draining");
    expect(released?.refcount).toBe(0);

    // Wait out the drain grace, then sweep: the box is surfaced as drainable.
    await new Promise((r) => setTimeout(r, settings.sandboxIdleGraceMs + 200));
    const swept = await reapStaleLeaseHolders(db, {
      workspaceId,
      viewerHolderTtlMs: settings.sandboxViewerHolderTtlMs,
      idleGraceMs: settings.sandboxIdleGraceMs,
    });
    expect(swept.drained.map((d) => d.sandboxGroupId)).toContain(sandboxGroupId);
  }, 60_000);

  test("a stale viewer holder (no heartbeat) is TTL-reaped → the box drains", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { sandboxGroupId, sessionId } = await seedWarmBox(accountId, workspaceId);
    const session = await getSession(db, workspaceId, sessionId);
    const attached = await attachViewer(
      { db, settings: localDeploymentSettings },
      { accountId, workspaceId, session: session! },
    );
    expect(attached.liveness).toBe("warm");

    // Do NOT heartbeat. Wait past the viewer-holder TTL, then sweep: the stale
    // viewer holder is reaped, refcount → 0, the box enters draining.
    await new Promise((r) => setTimeout(r, settings.sandboxViewerHolderTtlMs + 200));
    const swept = await reapStaleLeaseHolders(db, {
      workspaceId,
      viewerHolderTtlMs: settings.sandboxViewerHolderTtlMs,
      idleGraceMs: settings.sandboxIdleGraceMs,
    });
    expect(swept.reapedViewers).toBeGreaterThanOrEqual(1);
    const lease = await readLease(db, workspaceId, sandboxGroupId);
    expect(lease?.viewerHolders).toBe(0);
  }, 60_000);

  test("a stale-epoch viewer heartbeat is rejected (the split-brain fence)", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { leaseEpoch, sessionId } = await seedWarmBox(accountId, workspaceId);
    const session = await getSession(db, workspaceId, sessionId);
    const attached = await attachViewer(
      { db, settings: localDeploymentSettings },
      { accountId, workspaceId, session: session! },
    );
    // A heartbeat on the WRONG (superseded) epoch is rejected.
    const stale = await heartbeatSessionViewer(
      { db, settings: localDeploymentSettings },
      {
        accountId,
        workspaceId,
        sessionId,
        viewerId: attached.viewerId,
        expectedEpoch: leaseEpoch + 99,
      },
    );
    expect(stale).toBe(false);
    // A heartbeat on the CURRENT epoch succeeds.
    const fresh = await heartbeatSessionViewer(
      { db, settings: localDeploymentSettings },
      {
        accountId,
        workspaceId,
        sessionId,
        viewerId: attached.viewerId,
        expectedEpoch: attached.leaseEpoch,
      },
    );
    expect(fresh).toBe(true);
  }, 60_000);
});

// ── GATED live-Modal viewer-keep-warm (opt-in) ──────────────────────────────
// A viewer holder keeps a REAL Modal box alive with no turn, then release → the
// reaper drains it. Skips without Modal creds. The box is terminated in finally.

function hasModalCredentials(): boolean {
  if (process.env.MODAL_TOKEN_ID && process.env.MODAL_TOKEN_SECRET) return true;
  const tomlPath = join(homedir(), ".modal.toml");
  if (!existsSync(tomlPath)) return false;
  let toml: string;
  try {
    toml = readFileSync(tomlPath, "utf8");
  } catch {
    return false;
  }
  const wantedProfile = process.env.MODAL_PROFILE;
  for (const section of toml.split(/\n(?=\[)/)) {
    const nameMatch = /^\[([^\]]+)\]/.exec(section.trimStart());
    if (!nameMatch) continue;
    const hasTokenId = /\btoken_id\s*=/.test(section);
    const isActive = /\bactive\s*=\s*true\b/.test(section);
    if (!hasTokenId) continue;
    if (wantedProfile ? nameMatch[1] === wantedProfile : isActive) return true;
  }
  return false;
}

// inc-prod-direct-op-stdin-loop: one API-direct terminal request retried a
// lost Modal process for 11 hours while its direct holder kept the sandbox.
describe("API-direct operations always end and release their holder", () => {
  type Counter = { name: string; labels?: Record<string, unknown> };
  const recordingObservability = () => {
    const counters: Counter[] = [];
    const warnings: { message: string; attributes: Record<string, unknown> }[] = [];
    const observability = {
      incrementCounter: (input: Counter) => counters.push(input),
      observeHistogram: () => {},
      setGauge: () => {},
      debug: () => {},
      info: () => {},
      warn: (message: string, attributes: Record<string, unknown>) =>
        warnings.push({ message, attributes }),
      error: () => {},
    } as never;
    return { counters, warnings, observability };
  };
  const directHolders = async (workspaceId: string, sandboxGroupId: string) =>
    await admin<{ holder_id: string }[]>`
      select holder_id from sandbox_lease_holders where lease_id = (
        select id from sandbox_leases
        where workspace_id = ${workspaceId} and sandbox_group_id = ${sandboxGroupId})
      and kind = 'direct'`;

  test("a controller refusal is counted once on its own backend, not the chat's home", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { sessionId } = await seedWarmBox(accountId, workspaceId);
    const session = (await getSession(db, workspaceId, sessionId))!;
    const { counters, warnings, observability } = recordingObservability();
    for (const managedHome of [false, true]) {
      const refusal = new BrowserControlRequestError(503, {
        code: "resource_unavailable",
        message: "fixture refusal",
        retryable: true,
      });
      // Exercise both directions under a real managed lease. Only the controller
      // request itself is synthetic; the same refusal must reach the caller.
      await expect(
        withChannelARead(
          { db, settings: localDeploymentSettings, bus: new MemoryEventBus(), observability },
          {
            accountId,
            workspaceId,
            session: managedHome ? { ...session, sandboxBackend: "selfhosted" } : session,
            subjectId: "desktop",
            operation: "computer.read",
            managedHome,
          },
          async (handle) => {
            const track = managedHome
              ? handle.trackControllerRequest
              : handle.trackMachineControllerRequest;
            return await track(async (checkpoint) => {
              checkpoint();
              throw refusal;
            });
          },
        ),
      ).rejects.toBe(refusal);
    }
    const failures = counters.filter(
      (c) => c.name === "opengeni_channel_a_operation_failures_total",
    );
    expect(failures.map((c) => c.labels?.backend)).toEqual(["selfhosted", "local"]);
    const logs = warnings.filter((w) => w.message === "Channel-A operation failed");
    expect(logs.map((w) => w.attributes.backend)).toEqual(["selfhosted", "local"]);
  }, 60_000);

  test("a managed group refusal before lease acquisition is counted once even on handoff", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { sessionId, sandboxGroupId } = await seedWarmBox(accountId, workspaceId);
    const session = (await getSession(db, workspaceId, sessionId))!;
    for (const sandboxBackend of ["selfhosted", "local"] as const) {
      const { counters, observability } = recordingObservability();
      await expect(
        withChannelARead(
          { db, settings: localDeploymentSettings, bus: new MemoryEventBus(), observability },
          {
            accountId,
            workspaceId,
            session: { ...session, sandboxBackend, rigId: null, rigVersionId: crypto.randomUUID() },
            subjectId: "desktop",
            operation: "computer.read",
            managedHome: true,
          },
          async () => {
            throw new Error("must not reach the controller");
          },
        ),
      ).rejects.toMatchObject({ status: 403 });
      const failures = counters.filter(
        (c) => c.name === "opengeni_channel_a_operation_failures_total",
      );
      expect(failures.map((c) => c.labels)).toEqual([
        { backend: "local", op: "computer.read", reason: "request_rejected", status: "403" },
      ]);
      expect(await directHolders(workspaceId, sandboxGroupId)).toHaveLength(0);
    }
  }, 60_000);

  test("an operation whose provider keeps failing stops, answers 503 and releases its holder", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { sandboxGroupId, sessionId } = await seedWarmBox(accountId, workspaceId);
    const session = await getSession(db, workspaceId, sessionId);
    const { counters, warnings, observability } = recordingObservability();
    let providerCalls = 0;
    let heldWhileRunning = 0;

    const caught = await withChannelA(
      {
        db,
        // Stop on the 10th consecutive failure without waiting out the
        // failure window, which keeps short outages from stopping anything.
        settings: testSettings({
          ...localDeploymentSettings,
          sandboxDirectOperationFailureWindowMs: 0,
        }),
        bus: new MemoryEventBus(),
        observability,
      },
      {
        accountId,
        workspaceId,
        session: session!,
        subjectId: "terminal-script",
        operation: "terminal.exec",
      },
      async (handle) => {
        heldWhileRunning = (await directHolders(workspaceId, sandboxGroupId)).length;
        const provider = handle.homeSession as { pathExists?: unknown };
        const original = provider.pathExists;
        provider.pathExists = async () => {
          providerCalls += 1;
          throw new Error("Modal process handle is unavailable (missing_handle)");
        };
        try {
          // The incident's shape: a loop that swallows each provider failure
          // and retries until it sees proof it will never get.
          for (;;) {
            await handle.routingSession.pathExists("/workspace").catch(() => undefined);
            await Bun.sleep(10);
          }
        } finally {
          provider.pathExists = original;
        }
      },
    ).then(
      () => null,
      (error: unknown) => error,
    );

    expect(caught).toMatchObject({
      status: 503,
      code: "upstream_unavailable",
      // A terminal command may have run: never invite an automatic repeat.
      retryable: false,
      outcomeUnknown: true,
      details: { code: "sandbox_direct_operation_abandoned", reason: "provider_failures" },
    });
    expect(caught).toBeInstanceOf(ApiHttpError);
    expect(heldWhileRunning).toBe(1);
    expect(providerCalls).toBe(10);
    expect(await directHolders(workspaceId, sandboxGroupId)).toEqual([]);
    expect(counters).toContainEqual({
      name: "opengeni_sandbox_direct_operation_abandoned_total",
      help: expect.any(String),
      labels: { backend: "local", operation: "terminal.exec", reason: "provider_failures" },
    });
    expect(warnings).toContainEqual({
      message: "sandbox direct operation abandoned",
      attributes: expect.objectContaining({
        sessionId,
        operation: "terminal.exec",
        reason: "provider_failures",
        lastFailedOperation: "pathExists",
        consecutiveFailures: 10,
      }),
    });
    // Nothing keeps calling the provider after the request answered.
    const after = providerCalls;
    await Bun.sleep(500);
    expect(providerCalls).toBe(after);
  }, 90_000);

  const deadlineSettings = testSettings({
    ...localDeploymentSettings,
    sandboxDirectOperationDeadlineMs: 1_500,
  });
  const mutationAdmissions = async (workspaceId: string) =>
    await admin<{ provider_outcome: string | null; holder_id: string }[]>`
      select provider_outcome, holder_id from sandbox_workspace_mutation_admissions
      where workspace_id = ${workspaceId} and holder_kind = 'direct'`;

  test("a provider call still running at the deadline keeps the holder until it settles, then releases it", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { sandboxGroupId, sessionId } = await seedWarmBox(accountId, workspaceId);
    const session = await getSession(db, workspaceId, sessionId);
    const { counters, observability } = recordingObservability();
    let finishWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    let writeStarted = false;
    const startedAt = performance.now();

    const caught = await withChannelA(
      { db, settings: deadlineSettings, bus: new MemoryEventBus(), observability },
      {
        accountId,
        workspaceId,
        session: session!,
        subjectId: "files-script",
        operation: "fs.write",
      },
      async (handle) => {
        const provider = handle.homeSession as { writeFile?: unknown };
        // A mutating provider call that stops answering past the deadline and
        // the unwind grace, then lands.
        provider.writeFile = async () => {
          writeStarted = true;
          await writeGate;
          return undefined;
        };
        await handle.routingSession.writeFile({ path: "/workspace/late.txt", content: "x" });
        return "written";
      },
    ).then(
      () => null,
      (error: unknown) => error,
    );

    expect(writeStarted).toBe(true);
    expect(caught).toMatchObject({
      status: 503,
      code: "upstream_unavailable",
      retryable: false,
      outcomeUnknown: true,
      details: { code: "sandbox_direct_operation_abandoned", reason: "deadline" },
    });
    // Deadline plus the bounded unwind grace: the request answers on time.
    expect(performance.now() - startedAt).toBeLessThan(20_000);
    expect(counters).toContainEqual(
      expect.objectContaining({
        name: "opengeni_sandbox_direct_operation_abandoned_total",
        labels: { backend: "local", operation: "fs.write", reason: "deadline" },
      }),
    );
    // The write may still land, so the request keeps its holder and the
    // write's admission stays open instead of being recorded as rejected.
    expect(await directHolders(workspaceId, sandboxGroupId)).toHaveLength(1);
    const pending = await mutationAdmissions(workspaceId);
    expect(pending.length).toBeGreaterThan(0);
    expect(pending.every((row) => row.provider_outcome === null)).toBe(true);

    finishWrite();
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((await directHolders(workspaceId, sandboxGroupId)).length === 0) break;
      await Bun.sleep(50);
    }
    expect(await directHolders(workspaceId, sandboxGroupId)).toEqual([]);
    const settled = await mutationAdmissions(workspaceId);
    expect(settled.length).toBeGreaterThan(0);
    expect(settled.some((row) => row.provider_outcome === "rejected")).toBe(false);
    expect(settled.every((row) => row.provider_outcome !== null)).toBe(true);
  }, 60_000);

  test("a provider call that never returns answers at the deadline and leaves its holder to expire", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { sandboxGroupId, sessionId } = await seedWarmBox(accountId, workspaceId);
    const session = await getSession(db, workspaceId, sessionId);
    const { counters, warnings, observability } = recordingObservability();
    const startedAt = performance.now();

    const caught = await withChannelA(
      { db, settings: deadlineSettings, bus: new MemoryEventBus(), observability },
      {
        accountId,
        workspaceId,
        session: session!,
        subjectId: "files-script",
        operation: "fs.write",
      },
      async (handle) => {
        const provider = handle.homeSession as { writeFile?: unknown };
        provider.writeFile = async () => await new Promise<never>(() => {});
        return await handle.routingSession.writeFile({
          path: "/workspace/stuck.txt",
          content: "x",
        });
      },
    ).then(
      () => null,
      (error: unknown) => error,
    );

    expect(caught).toMatchObject({
      status: 503,
      code: "upstream_unavailable",
      details: { code: "sandbox_direct_operation_abandoned", reason: "deadline" },
    });
    expect(performance.now() - startedAt).toBeLessThan(20_000);
    expect(counters).toContainEqual(
      expect.objectContaining({
        name: "opengeni_sandbox_direct_operation_abandoned_total",
        labels: { backend: "local", operation: "fs.write", reason: "deadline" },
      }),
    );
    // The write may still land, so the holder is not released (that would
    // record it as rejected). After as long again as the limit, the request
    // stops heartbeating and the holder TTL reaper takes over, as after a
    // crashed pod; the write's admission stays open as a fence.
    expect(await directHolders(workspaceId, sandboxGroupId)).toHaveLength(1);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (
        warnings.some((w) => w.message.startsWith("sandbox direct operation work did not settle"))
      )
        break;
      await Bun.sleep(50);
    }
    expect(warnings).toContainEqual({
      message: "sandbox direct operation work did not settle; leaving its holder to expire",
      attributes: expect.objectContaining({ sessionId, operation: "fs.write" }),
    });
    expect(await directHolders(workspaceId, sandboxGroupId)).toHaveLength(1);
    const admissions = await mutationAdmissions(workspaceId);
    expect(admissions.length).toBeGreaterThan(0);
    expect(admissions.every((row) => row.provider_outcome === null)).toBe(true);
  }, 60_000);

  test("an operation stuck outside the provider answers at the deadline and releases its holder; reads say to retry", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { sandboxGroupId, sessionId } = await seedWarmBox(accountId, workspaceId);
    const session = await getSession(db, workspaceId, sessionId);
    const caught = await withChannelA(
      { db, settings: deadlineSettings, bus: new MemoryEventBus() },
      {
        accountId,
        workspaceId,
        session: session!,
        subjectId: "terminal-script",
        operation: "terminal.exec",
      },
      async () => await new Promise<never>(() => {}),
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect(caught).toMatchObject({
      status: 503,
      retryable: false,
      outcomeUnknown: true,
      details: { code: "sandbox_direct_operation_abandoned", reason: "deadline" },
    });
    expect((caught as ApiHttpError).message).toContain("2-second limit");
    expect(await directHolders(workspaceId, sandboxGroupId)).toEqual([]);

    // A read started nothing: it says to try again and carries no unknown outcome.
    const read = await withChannelARead(
      { db, settings: deadlineSettings, bus: new MemoryEventBus() },
      {
        accountId,
        workspaceId,
        session: session!,
        subjectId: "files-script",
        operation: "fs.list",
      },
      async () => await new Promise<never>(() => {}),
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect(read).toMatchObject({
      status: 503,
      retryable: true,
      details: { code: "sandbox_direct_operation_abandoned", reason: "deadline" },
    });
    expect((read as ApiHttpError).outcomeUnknown).toBeFalsy();
    expect((read as ApiHttpError).message).toContain("Try again shortly");
    expect(await directHolders(workspaceId, sandboxGroupId)).toEqual([]);

    // An attach goes through the read seam but mints a viewer grant: it may
    // have acted, so it is not marked safe to repeat.
    for (const operation of ["browser.attach", "computer.attach"] as const) {
      const attach = await withChannelARead(
        { db, settings: deadlineSettings, bus: new MemoryEventBus() },
        { accountId, workspaceId, session: session!, subjectId: "viewer", operation },
        async () => await new Promise<never>(() => {}),
      ).then(
        () => null,
        (error: unknown) => error,
      );
      expect(attach).toMatchObject({ status: 503, retryable: false, outcomeUnknown: true });
    }
  }, 60_000);

  test("a stopped request answers on time while its release waits for the lease row, then releases", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { sandboxGroupId, sessionId } = await seedWarmBox(accountId, workspaceId);
    const session = await getSession(db, workspaceId, sessionId);
    let unlock!: () => void;
    const unlocked = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    // Never left locked past the test, whatever the code under test does.
    const safety = setTimeout(() => unlock(), 25_000);
    let lockHolder: Promise<unknown> | undefined;
    const startedAt = performance.now();
    const caught = await withChannelA(
      { db, settings: deadlineSettings, bus: new MemoryEventBus() },
      {
        accountId,
        workspaceId,
        session: session!,
        subjectId: "terminal-script",
        operation: "terminal.exec",
      },
      async () => {
        // Another transaction holds the lease row, which the release locks.
        let locked!: () => void;
        const lockTaken = new Promise<void>((resolve) => {
          locked = resolve;
        });
        lockHolder = admin.begin(async (tx) => {
          await tx`select id from sandbox_leases
            where workspace_id = ${workspaceId} and sandbox_group_id = ${sandboxGroupId}
            for update`;
          locked();
          await unlocked;
        });
        await lockTaken;
        return await new Promise<never>(() => {});
      },
    ).then(
      () => null,
      (error: unknown) => error,
    );
    const answeredAfterMs = performance.now() - startedAt;
    expect(caught).toMatchObject({
      status: 503,
      details: { code: "sandbox_direct_operation_abandoned", reason: "deadline" },
    });
    // Deadline, unwind grace and the bounded release wait. Before: the answer
    // waited for the lease row (here until the 25 s safety unlock).
    expect(answeredAfterMs).toBeLessThan(15_000);
    unlock();
    clearTimeout(safety);
    await lockHolder;
    // The release finishes in the background once the row is free.
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((await directHolders(workspaceId, sandboxGroupId)).length === 0) break;
      await Bun.sleep(50);
    }
    expect(await directHolders(workspaceId, sandboxGroupId)).toEqual([]);
  }, 60_000);

  test("a request stopped before its cold sandbox starts never starts it", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const created = await createSession(db, {
      accountId,
      workspaceId,
      initialMessage: "cold direct",
      resources: [],
      metadata: {},
      model: "m",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "local",
    });
    const session = await getSession(db, workspaceId, created.id);
    let operationRan = false;
    let unlock!: () => void;
    const unlocked = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    const safety = setTimeout(() => unlock(), 25_000);
    // Hold the request's envelope lookup (it runs after the lease is taken and
    // before the box starts) until the request has stopped and answered.
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const lockHolder = admin.begin(async (tx) => {
      await tx`lock table sandbox_session_envelopes in access exclusive mode`;
      locked();
      await unlocked;
    });
    await lockTaken;
    const caught = await withChannelA(
      {
        db,
        settings: testSettings({
          ...localDeploymentSettings,
          sandboxWarmingTimeoutMs: 1_000,
          sandboxDirectOperationDeadlineMs: 1_000,
        }),
        bus: new MemoryEventBus(),
      },
      {
        accountId,
        workspaceId,
        session: session!,
        subjectId: "terminal-script",
        operation: "terminal.exec",
      },
      async () => {
        operationRan = true;
        return "ran";
      },
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect(caught).toMatchObject({
      status: 503,
      details: { code: "sandbox_direct_operation_abandoned", reason: "deadline" },
    });
    expect(await directHolders(workspaceId, created.sandboxGroupId)).toEqual([]);
    unlock();
    clearTimeout(safety);
    await lockHolder;
    // The lookup now resolves for a request that already answered.
    let lease = await readLease(db, workspaceId, created.sandboxGroupId);
    for (let attempt = 0; attempt < 200 && lease?.liveness === "warming"; attempt += 1) {
      await Bun.sleep(50);
      lease = await readLease(db, workspaceId, created.sandboxGroupId);
    }
    // Before: the answered request went on to create the box.
    expect(lease).toMatchObject({ liveness: "cold", instanceId: null });
    expect(operationRan).toBe(false);
  }, 60_000);

  test("a terminal command that loses its process stops at the deadline, and the reconciler can take the process", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { sandboxGroupId, sessionId } = await seedWarmBox(accountId, workspaceId);
    const session = await getSession(db, workspaceId, sessionId);
    const { counters, observability } = recordingObservability();
    const retainedProcesses = async () =>
      await admin<{ state: string; owner_actor_kind: string; direct_owner_live: boolean }[]>`
        select process.state, process.owner_actor_kind,
          exists (
            select 1 from sandbox_workspace_mutation_admissions admission
            join sandbox_lease_holders holder
              on holder.lease_id = admission.lease_id
             and holder.kind = 'direct'
             and holder.holder_id = admission.holder_id
            where admission.id = process.parent_admission_id
          ) as direct_owner_live
        from sandbox_retained_processes process
        where process.workspace_id = ${workspaceId}`;
    let whileRunning: Awaited<ReturnType<typeof retainedProcesses>> = [];
    let lostCalls = 0;

    const caught = await withChannelA(
      {
        db,
        settings: testSettings({
          ...localDeploymentSettings,
          sandboxDirectOperationDeadlineMs: 6_000,
        }),
        bus: new MemoryEventBus(),
        observability,
      },
      {
        accountId,
        workspaceId,
        session: session!,
        subjectId: "terminal-script",
        operation: "terminal.exec",
      },
      async (handle) => {
        const provider = handle.homeSession as Record<string, unknown>;
        const lost = async (): Promise<never> => {
          lostCalls += 1;
          throw new Error("Modal process handle is unavailable (missing_handle)");
        };
        // The command starts, through whichever method the backend uses; from
        // then on every call about it fails, so its timeout's cancellation can
        // never get exit proof (on Modal this was the 11-hour stdin loop; the
        // failure budget is covered in the runtime tests).
        for (const method of ["exec", "execCommand"]) {
          const start = provider[method] as (...args: unknown[]) => Promise<unknown>;
          provider[method] = async (...args: unknown[]) => {
            const started = await start.apply(handle.homeSession, args);
            // The sandbox's own setup commands run before it and stay intact.
            if (!JSON.stringify(args).includes("sleep 30")) return started;
            provider.exec = lost;
            provider.writeStdin = lost;
            provider.execCommand = lost;
            return started;
          };
        }
        const pending = handle.service.terminalExec({
          command: "sleep 30",
          cwd: "",
          timeoutMs: 1_000,
          emitStream: false,
        });
        for (let attempt = 0; attempt < 80 && whileRunning.length === 0; attempt += 1) {
          await Bun.sleep(50);
          whileRunning = await retainedProcesses();
        }
        return await pending;
      },
    ).then(
      () => null,
      (error: unknown) => error,
    );

    expect(caught).toMatchObject({
      status: 503,
      retryable: false,
      outcomeUnknown: true,
      details: { code: "sandbox_direct_operation_abandoned", reason: "deadline" },
    });
    expect(counters).toContainEqual(
      expect.objectContaining({
        name: "opengeni_sandbox_direct_operation_abandoned_total",
        labels: { backend: "local", operation: "terminal.exec", reason: "deadline" },
      }),
    );
    // While the request ran, its live direct owner kept the reconciler away;
    // once it stopped, the process is the reconciler's to settle.
    expect(whileRunning).toEqual([
      { state: "active", owner_actor_kind: "direct", direct_owner_live: true },
    ]);
    expect(await directHolders(workspaceId, sandboxGroupId)).toEqual([]);
    expect(await retainedProcesses()).toEqual([
      { state: "active", owner_actor_kind: "direct", direct_owner_live: false },
    ]);
    // Nothing keeps calling the provider after the request answered.
    const after = lostCalls;
    expect(after).toBeGreaterThan(0);
    await Bun.sleep(1_500);
    expect(lostCalls).toBe(after);
  }, 120_000);

  test("a healthy operation is unaffected and its provider calls succeed", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { sandboxGroupId, sessionId } = await seedWarmBox(accountId, workspaceId);
    const session = await getSession(db, workspaceId, sessionId);
    const { counters, observability } = recordingObservability();
    const out = await withChannelA(
      { db, settings: localDeploymentSettings, bus: new MemoryEventBus(), observability },
      { accountId, workspaceId, session: session!, subjectId: "terminal-script" },
      async ({ service }) =>
        await service.terminalExec({
          command: "printf ok",
          cwd: "",
          timeoutMs: 30_000,
          emitStream: false,
        }),
    );
    expect(out).toMatchObject({ stdout: "ok", exitCode: 0, running: false });
    expect(await directHolders(workspaceId, sandboxGroupId)).toEqual([]);
    expect(
      counters.filter((c) => c.name === "opengeni_sandbox_direct_operation_abandoned_total"),
    ).toEqual([]);
  }, 60_000);

  test("a client that disconnects while a commit loads stops Git in the sandbox", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { sandboxGroupId, sessionId } = await seedWarmBox(accountId, workspaceId);
    const session = (await getSession(db, workspaceId, sessionId))!;
    const { counters, observability } = recordingObservability();
    const inBox = async (command: string) =>
      (
        await withChannelA(
          { db, settings: localDeploymentSettings, bus: new MemoryEventBus() },
          { accountId, workspaceId, session, subjectId: "terminal-script" },
          async ({ service }) =>
            await service.terminalExec({
              command,
              cwd: "",
              timeoutMs: 30_000,
              emitStream: false,
            }),
        )
      ).stdout;
    // Printing this commit's patch takes ten minutes: Git calls the script.
    await inBox(
      [
        "git init -q -b main . && printf 'one\\n' > a.txt && git add a.txt",
        "git -c user.name=T -c user.email=t@example.com commit -q -m first",
        "printf '#!/bin/sh\\necho $PPID $$ > .git/new && mv .git/new .git/stalled\\n' > .git/stall",
        "printf 'while :; do sleep 0.2; done\\n' >> .git/stall && chmod +x .git/stall",
      ].join(" && "),
    );

    const delegationSecret = "commit-view-delegation-secret";
    const app = new Hono();
    registerSessionRoutes(app, {
      settings: testSettings({
        ...localDeploymentSettings,
        productAccessMode: "managed",
        delegationSecret,
      }),
      db,
      bus: new MemoryEventBus(),
      observability,
      workflowClient: stubWorkflowClient(),
      githubStateSecret: "x",
      objectStorage: null,
      documentIndexer: { indexDocument: async () => {} },
      getDocumentServices: () => ({}) as never,
    } as unknown as ApiRouteDeps);
    const answered: number[] = [];
    const server = Bun.serve({
      port: 0,
      idleTimeout: 60,
      fetch: async (request) => {
        const response = await app.fetch(request);
        answered.push(response.status);
        return response;
      },
    });
    const token = await signDelegatedAccessToken(delegationSecret, {
      accountId,
      workspaceId,
      subjectId: "commit-viewer",
      permissions: ["files:read"],
      principalKind: "human_session",
      exp: Math.floor(Date.now() / 1000) + 3_600,
    });
    const show = (signal?: AbortSignal) =>
      fetch(new URL(`/v1/workspaces/${workspaceId}/sessions/${sessionId}/git/show`, server.url), {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ ref: "HEAD" }),
        ...(signal ? { signal } : {}),
      });
    const eventually = async (condition: () => Promise<boolean> | boolean) => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (await condition()) return true;
        await Bun.sleep(100);
      }
      return false;
    };
    // Git itself and the script it waits for.
    let pids: number[] = [];
    const running = () =>
      pids.filter((pid) => {
        try {
          return process.kill(pid, 0);
        } catch {
          return false;
        }
      });
    try {
      const shown = await show();
      expect(shown.status).toBe(200);
      const body = GitShowResponse.parse(await shown.json());
      expect(body.files.map((file) => [file.path, file.status, file.hunks.length])).toEqual([
        ["a.txt", "added", 1],
      ]);

      await inBox('git config diff.external "$PWD/.git/stall"');
      const viewer = new AbortController();
      const request = show(viewer.signal).then(
        () => "answered",
        () => "disconnected",
      );
      await eventually(async () => {
        const recorded = await inBox("cat .git/stalled 2>/dev/null");
        pids = recorded.split(/\s+/).filter(Boolean).map(Number);
        return pids.length > 0;
      });
      expect(running()).toHaveLength(2);

      viewer.abort();
      expect(await request).toBe("disconnected");
      expect(await eventually(() => running().length === 0)).toBe(true);
      expect(await eventually(() => answered.length === 2)).toBe(true);
      expect(answered).toEqual([200, 499]);
      expect(await directHolders(workspaceId, sandboxGroupId)).toEqual([]);
      expect(
        counters
          .filter((c) => c.name === "opengeni_channel_a_operation_failures_total")
          .map((c) => c.labels?.reason),
      ).toEqual(["request_cancelled"]);
      expect(
        counters.filter((c) => c.name === "opengeni_sandbox_direct_operation_abandoned_total"),
      ).toEqual([]);
    } finally {
      for (const pid of running()) process.kill(pid, "SIGKILL");
      await server.stop(true);
    }
  }, 90_000);
});

describe("a stored host-backend session the deployment does not serve", () => {
  // Rows stored before the create-time gate (or shared-box children of one)
  // may still name `local` or `docker` on a cloud deployment. Every API-direct
  // surface (terminal exec, files, browser, computer through Channel A, and
  // viewer attach) must refuse with a plain 409 before building a box on the
  // API host. The local provider is runnable in this process, so the refusal
  // comes from deployment configuration, not a missing runtime.
  const modalDeployment = testSettings({
    ...settings,
    sandboxBackend: "modal",
    modalTokenId: "ak-test",
    modalTokenSecret: "as-test",
  });

  async function storedHostSession(backend: "local" | "docker") {
    const { accountId, workspaceId } = await freshWorkspace();
    const session = await createSession(db, {
      accountId,
      workspaceId,
      initialMessage: "stored before the create gate",
      resources: [],
      metadata: {},
      model: "m",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: backend,
    });
    return { accountId, workspaceId, session };
  }

  async function refusal(run: () => Promise<unknown>): Promise<HTTPException> {
    let caught: unknown;
    try {
      await run();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HTTPException);
    return caught as HTTPException;
  }

  for (const backend of ["local", "docker"] as const) {
    test(`a ${backend} row gets 409 from a Channel A command and from viewer attach, with no box`, async () => {
      if (!available) return;
      const { accountId, workspaceId, session } = await storedHostSession(backend);
      const build = spyOn(PROVIDER_REGISTRY[backend], "build");
      let ran = false;
      try {
        const exec = await refusal(() =>
          withChannelA(
            { db, settings: modalDeployment, bus: new MemoryEventBus() },
            { accountId, workspaceId, session: session as never, subjectId: "terminal-exec" },
            async () => {
              ran = true;
              return "ran on the API host";
            },
          ),
        );
        expect(exec.status).toBe(409);
        expect(exec.message).toBe(UNSERVED_HOST_SANDBOX_BACKEND_MESSAGE);

        const viewer = await refusal(() =>
          attachViewer({ db, settings: modalDeployment }, { accountId, workspaceId, session }),
        );
        expect(viewer.status).toBe(409);
        expect(viewer.message).toBe(UNSERVED_HOST_SANDBOX_BACKEND_MESSAGE);

        expect(ran).toBe(false);
        expect(build).not.toHaveBeenCalled();
        expect(await readLease(db, workspaceId, session.sandboxGroupId)).toBeNull();
      } finally {
        build.mockRestore();
      }
    }, 60_000);
  }

  test("the deployment's own host backend still attaches", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const { sessionId } = await seedWarmBox(accountId, workspaceId);
    const session = await getSession(db, workspaceId, sessionId);
    const result = await withChannelA(
      { db, settings: localDeploymentSettings, bus: new MemoryEventBus() },
      { accountId, workspaceId, session: session as never, subjectId: "terminal-exec" },
      async () => "ran in the deployment's own box",
    );
    expect(result).toBe("ran in the deployment's own box");
  }, 60_000);
});

const liveGate = process.env.OPENGENI_P14_LIVE_MODAL === "1" && hasModalCredentials();

describe("P1.4 GATED live-Modal viewer-keep-warm (opt-in)", () => {
  test.skipIf(!liveGate)(
    "a viewer holder keeps a real Modal box warm with no turn, then release → reaper drains",
    async () => {
      if (!available) return;
      const { createApiSandboxClient } = await import("../src/sandbox/access");
      const liveSettings = testSettings({
        sandboxBackend: "modal",
        sandboxOwnershipEnabled: true,
        modalAppName: process.env.OPENGENI_MODAL_SMOKE_APP ?? "opengeni-p14-viewer-keepwarm",
        modalImageRef: process.env.OPENGENI_MODAL_SMOKE_IMAGE ?? "python:3.12-slim",
        modalTimeoutSeconds: 600,
        modalIdleTimeoutSeconds: 300,
        sandboxLeaseTtlMs: 60_000,
        sandboxViewerHolderTtlMs: 60_000,
        sandboxIdleGraceMs: 1_000,
      });
      const { accountId, workspaceId } = await freshWorkspace();
      const modalClient = createApiSandboxClient(liveSettings) as unknown as {
        backendId: string;
        create(args?: unknown): Promise<{
          state?: unknown;
          delete?: () => Promise<void>;
          running?: () => Promise<boolean>;
        }>;
        serializeSessionState(state: unknown): Promise<Record<string, unknown>>;
      };
      const session = await createSession(db, {
        accountId,
        workspaceId,
        initialMessage: "live",
        resources: [],
        metadata: {},
        model: "m",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "modal",
      });

      let box: Awaited<ReturnType<typeof modalClient.create>> | null = null;
      try {
        // Create a real box + fold its envelope onto the group lease (a warm box).
        box = await modalClient.create();
        const resumeState = await modalClient.serializeSessionState(box.state);
        const acquired = await acquireLease(db, {
          computePolicy: "unbounded_test_fixture",
          accountId,
          workspaceId,
          sandboxGroupId: session.sandboxGroupId,
          kind: "turn",
          holderId: "live-seed",
          subjectId: session.id,
          backend: "modal",
          leaseTtlMs: 60_000,
        });
        await commitWarmingToWarm(db, {
          accountId,
          workspaceId,
          sandboxGroupId: session.sandboxGroupId,
          expectedEpoch: acquired.lease.leaseEpoch,
          instanceId: "live",
          dataPlaneUrl: null,
          resumeBackendId: "modal",
          resumeState,
          leaseTtlMs: 60_000,
        });
        await admin`delete from sandbox_lease_holders where holder_id = 'live-seed'`;
        await admin`update sandbox_leases set refcount=0, turn_holders=0
          where workspace_id=${workspaceId} and sandbox_group_id=${session.sandboxGroupId}`;

        // A viewer attaches (ATTACHED path, box already warm) and keeps it alive.
        const attached = await attachViewer(
          { db, settings: liveSettings },
          { accountId, workspaceId, session },
        );
        expect(attached.liveness).toBe("warm");
        expect(await box.running?.()).toBe(true);

        // Detach → drain → the box is surfaced drainable after the grace.
        await detachViewer(
          { db, settings: liveSettings },
          {
            accountId,
            workspaceId,
            sandboxGroupId: session.sandboxGroupId,
            viewerId: attached.viewerId,
          },
        );
        await new Promise((r) => setTimeout(r, liveSettings.sandboxIdleGraceMs + 500));
        const swept = await reapStaleLeaseHolders(db, {
          workspaceId,
          viewerHolderTtlMs: liveSettings.sandboxViewerHolderTtlMs,
          idleGraceMs: liveSettings.sandboxIdleGraceMs,
        });
        expect(swept.drained.map((d) => d.sandboxGroupId)).toContain(session.sandboxGroupId);
      } finally {
        try {
          await box?.delete?.();
        } catch (error) {
          console.error(`[p14 live teardown] ${errorMessage(error)}`);
        }
      }
    },
    300_000,
  );

  test.skipIf(liveGate)(
    "live-Modal viewer-keep-warm is skipped without OPENGENI_P14_LIVE_MODAL=1 + creds",
    () => {
      expect(liveGate).toBe(false);
    },
  );
});
