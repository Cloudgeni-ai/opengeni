import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { signDelegatedAccessToken, type AccessGrant, type Permission } from "@opengeni/contracts";
import * as core from "@opengeni/core";
import {
  fileOwnerContextForAgent,
  resolveNewArtifactAudience,
  siteViewerForGrant,
  type ApiRouteDeps,
  type SessionWorkflowClient,
} from "@opengeni/core";
import {
  acceptSessionFileAttachments,
  addSessionSystemUpdate,
  appendSessionEvents,
  applySkillLifecycle,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  completeFileUpload,
  createAgent,
  createDb,
  createEventSource,
  createFileUpload,
  createRecording,
  createScheduledTask,
  createSession,
  createWorkspaceArtifact,
  getFile,
  getGeneratedImageArtifact,
  getGeneratedImageArtifacts,
  getGeneratedVideoArtifact,
  getSessionAgentMemoryState,
  initializeSessionStartAtomically,
  listFilesForSubject,
  saveKnowledgeEntry,
  removeWorkspaceMember,
  savePersonalInstructions,
  setScheduledTaskEvents,
  updateOrganizationMember,
  withSessionRlsActorContext,
  type DbClient,
  type KnowledgeContext,
} from "@opengeni/db";
import { enqueueSessionTurnForTest } from "@opengeni/db/session-turn-fixtures";
import type { ObjectStorage } from "@opengeni/storage";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { withAccessGrantSessionRlsContext } from "../src/access-grant-rls";
import { resolveDelegationAgent } from "../src/agent-delegation";
import { createApp } from "../src/app";
import { registerKnowledgeEntryTools } from "../src/mcp/knowledge-entries";
import { buildOpenGeniMcpServer } from "../src/mcp/server";

// What an agent's own requests may read once the person its chat learns for has
// lost access to the workspace. Real PostgreSQL under the restricted runtime
// role and the request's own database identity, after the real commands.
// Every request the agent makes to the API is refused then, because the person
// holds nothing here any more (turn-person-permissions-postgres.test.ts). The
// readers below that check hide their private things on their own.
setDefaultTimeout(180_000);
const SECRET = "person-left-test-secret";
const PERSON_LEFT =
  "The person this task works for no longer has access to this workspace, so Knowledge can't be read or changed in this chat.";
const refusal = (action: string) =>
  `The person this turn works for doesn't have permission to ${action} in this workspace, so nothing was done. A workspace admin can change that. Don't retry it in this turn.`;
const PERMISSIONS: Permission[] = [
  "documents:search",
  "documents:manage",
  "workspace:read",
  "sessions:read",
  "sessions:control",
  "files:read",
  "files:upload",
  "sessions:create",
  "scheduled_tasks:manage",
  "scheduled_tasks:run",
  "artifacts:read",
  "artifacts:publish",
];
let shared: RestrictedRuntimeTestDatabase;
let client: DbClient;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("person-left-requests");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  // Changing a membership resolves its digest in the product schema.
  await shared.admin.unsafe(`alter extension pgcrypto set schema ${shared.schema}`);
  client = createDb(shared.appUrl, { searchPath: shared.schema });
}, 600_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const settings = testSettings({
  productAccessMode: "managed",
  delegationSecret: SECRET,
  environmentsEncryptionKey: Buffer.alloc(32, 41).toString("base64"),
  sandboxBackend: "none",
  mcpServers: [],
  eventTriggersEnabled: true,
});

const objectStorage = {
  bucket: "test",
  backend: "s3-compatible",
  maxSinglePutSizeBytes: 5_000_000_000,
  createGetUrl: async ({ key }: { key: string }) => ({
    url: `https://storage.example.test/${key}`,
    expiresAt: new Date(Date.now() + 300_000),
  }),
  createPutUrl: async ({ key }: { key: string }) => ({
    url: `https://storage.example.test/${key}`,
    requiredHeaders: {},
    expiresAt: new Date(Date.now() + 300_000),
  }),
  headFile: async (file: { contentType: string }) => ({
    ContentLength: 5,
    ContentType: file.contentType,
    Metadata: {},
  }),
  getFileBytes: async () => new TextEncoder().encode("hello"),
  fileExists: async () => true,
} as unknown as ObjectStorage;

type Leaving = "suspend" | "offboard" | "remove";

/** A colleague's chat where the person wrote last, with a file of theirs. */
async function fixture(learnsFor: "the person" | "the workspace") {
  const id = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "person-left-requests",
    accountExternalId: id,
    accountName: "Person left",
    workspaceExternalSource: "person-left-requests",
    workspaceExternalId: id,
    workspaceName: "Person left",
    subjectId: "service:bootstrap",
  });
  const bootstrap = access.workspaceGrants[0]!;
  const scope = { accountId: bootstrap.accountId, workspaceId: bootstrap.workspaceId! };
  const addToWorkspace = async (subjectId: string, role: "owner" | "member") =>
    await shared.admin`insert into workspace_memberships
        (account_id, workspace_id, subject_id, role, permissions)
      values (${scope.accountId}, ${scope.workspaceId}, ${subjectId}, ${role},
        ${shared.admin.json([...PERMISSIONS, ...(role === "owner" ? ["workspace:admin"] : [])])})`;
  const join = async (role: "owner" | "member") => {
    const subjectId = `user:${crypto.randomUUID()}`;
    const [personal] = await shared.admin`insert into workspaces
        (account_id, name, external_source, external_id)
      values (${scope.accountId}, 'Personal', 'opengeni:organization-membership',
        ${`${scope.accountId}:${subjectId}`}) returning id`;
    const [membership] = await shared.admin`insert into organization_memberships
        (account_id, subject_id, role, status, personal_workspace_id, authorization_revision)
      values (${scope.accountId}, ${subjectId}, ${role}, 'active', ${personal!.id}, 1)
      returning id`;
    await addToWorkspace(subjectId, role);
    return { subjectId, membershipId: String(membership!.id) };
  };
  const colleague = await join("owner");
  const person = await join("member");
  const human: KnowledgeContext = {
    ...scope,
    actor: {
      kind: "human",
      principalKind: "human_session",
      subjectId: person.subjectId,
      writeScopes: ["workspace", "personal"],
      settingsScopes: ["workspace", "personal"],
      review: true,
    },
  };
  const fact = async (owner: "workspace" | "personal", title: string) =>
    await saveKnowledgeEntry(client.db, human, {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      scope: owner,
      entry: {
        kind: "fact",
        title,
        content: `Renewal ${title}`,
        groupIds: [],
        evidence: [],
        relationships: [],
      },
    });
  const privateFact = await fact("personal", "PRIVATE_FACT");
  const sharedFact = await fact("workspace", "SHARED_FACT");
  await savePersonalInstructions(client.db, {
    ...scope,
    subjectId: person.subjectId,
    content: "PRIVATE_RULE",
    expectedVersion: 0,
    source: "human",
    status: "applied",
  });
  const skill = async (owner: "user" | "workspace", name: string) => {
    const skillId = crypto.randomUUID();
    await applySkillLifecycle(
      client.db,
      {
        ...scope,
        actor: { kind: "human", subjectId: person.subjectId, principalKind: "human_session" },
      },
      {
        operation: "save",
        operationId: crypto.randomUUID(),
        skillId,
        expectedRevisionId: null,
        expectedScopeVersion: 1,
        scope: owner,
        stableKey: name,
        title: name,
        description: `Use for ${name}`,
        files: [
          {
            path: "SKILL.md",
            content: `---\nname: ${name}\ndescription: Use for ${name}\n---\nBODY_OF_${name}`,
          },
        ],
        reason: "Test",
      },
    );
    return skillId;
  };
  const skills = {
    theirs: await skill("user", "private-notes"),
    shared: await skill("workspace", "shared-checklist"),
  };
  const owner = { subjectId: person.subjectId, privateFileOwnerSubjectId: person.subjectId };
  const file = async (name: string, isPrivate: boolean) =>
    await withSessionRlsActorContext(owner, async () => {
      const uploaded = await createFileUpload(client.db, {
        ...scope,
        fileId: crypto.randomUUID(),
        ...(isPrivate ? { privateOwnerSubjectId: person.subjectId } : {}),
        filename: name,
        safeFilename: name,
        contentType: "text/plain",
        sizeBytes: 5,
        bucket: "test",
        objectKey: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      });
      return (await completeFileUpload(client.db, scope.workspaceId, uploaded.uploadId)).id;
    });
  const files = {
    private: await file("private.txt", true),
    attached: await file("attached.txt", true),
    shared: await file("shared.txt", false),
  };

  const { id: sessionId } = await createSession(client.db, {
    ...scope,
    ...(learnsFor === "the person" ? { memoryScope: "user" as const } : {}),
    createdBy: { kind: "subject", subjectId: colleague.subjectId },
    initialMessage: "Start",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(client.db, {
    ...scope,
    sessionId,
    reasoningEffortFallback: "medium",
    createdEventPayload: {},
  });
  const claim = async () => {
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
      sessionId,
      workflowId: `session-${sessionId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`Not claimed: ${claimed.reason}`);
    await appendSessionEvents(client.db, scope.workspaceId, sessionId, [
      { type: "turn.started", turnId: claimed.turn.id, turnAttemptId: attemptId, payload: {} },
    ]);
    return { turn: claimed.turn, attemptId };
  };
  const settle = async ({ turn, attemptId }: Awaited<ReturnType<typeof claim>>) =>
    await applySessionTurnSettlement(client.db, scope.workspaceId, {
      sessionId,
      turnId: turn.id,
      triggerEventId: turn.triggerEventId,
      attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: {} }],
    });
  const opening = await claim();
  expect(opening.turn.initiatingHumanSubjectId).toBe(colleague.subjectId);
  await settle(opening);
  const resources = [{ kind: "file" as const, fileId: files.attached }];
  const [trigger] = await appendSessionEvents(client.db, scope.workspaceId, sessionId, [
    { type: "user.message", payload: { text: "Look at this", resources } },
  ]);
  await withSessionRlsActorContext(owner, async () => {
    const queued = await enqueueSessionTurnForTest(client.db, {
      ...scope,
      sessionId,
      triggerEventId: trigger!.id,
      temporalWorkflowId: `session-${sessionId}`,
      source: "user",
      prompt: "Look at this",
      resources,
      tools: [],
      model: "scripted-model",
      reasoningEffort: "medium",
      sandboxBackend: "none",
      metadata: {},
      initiator: { kind: "subject", subjectId: person.subjectId },
    });
    await acceptSessionFileAttachments(client.db, {
      ...scope,
      sessionId,
      turnId: queued.id,
      subjectId: person.subjectId,
      resources,
    });
  });
  const theirs = await claim();
  expect(theirs.turn.initiatingHumanSubjectId).toBe(person.subjectId);

  /** The person may lose access; then a child of someone's work reports to the chat. */
  const next = async (kind: Leaving | null, worksFor: "person" | "colleague") => {
    await settle(theirs);
    if (kind === "remove") {
      expect(
        await removeWorkspaceMember(client.db, {
          ...scope,
          actorSubjectId: colleague.subjectId,
          targetSubjectId: person.subjectId,
        }),
      ).toBe(true);
    } else if (kind) {
      const operationId = crypto.randomUUID();
      await updateOrganizationMember(client.db, {
        organizationId: scope.accountId,
        actorSubjectId: colleague.subjectId,
        operationId,
        membershipId: person.membershipId,
        transition: { kind, expectedAuthorizationRevision: 1, operationId },
      });
    }
    const childSessionId = crypto.randomUUID();
    const parent = worksFor === "person" ? theirs : opening;
    await addSessionSystemUpdate(client.db, {
      ...scope,
      sessionId,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: childSessionId,
      dedupeKey: `result:${childSessionId}`,
      summary: "Child finished",
      payload: { type: "child_terminal_result", childSessionId, status: "idle" },
      lineage: { parentSessionId: sessionId, childSessionId, parentTurnId: parent.turn.id },
      personalConnectionDelegations: [],
    });
    const claimed = await claim();
    // The turn still names whom it works for.
    expect(claimed.turn.initiatingHumanSubjectId).toBe(
      (worksFor === "person" ? person : colleague).subjectId,
    );
    return await agentOf({ ...scope, sessionId, ...claimed });
  };

  return {
    ...scope,
    sessionId,
    person,
    colleague,
    files,
    skills,
    privateFact,
    sharedFact,
    next,
    agent: await agentOf({ ...scope, sessionId, ...theirs }),
    leave: async (kind: Leaving) => await next(kind, "person"),
    /** Back in the organization, and added to the workspace again. */
    comeBack: async () => {
      const operationId = crypto.randomUUID();
      await updateOrganizationMember(client.db, {
        organizationId: scope.accountId,
        actorSubjectId: colleague.subjectId,
        operationId,
        membershipId: person.membershipId,
        transition: { kind: "reactivate", expectedAuthorizationRevision: 2, operationId },
      });
      await addToWorkspace(person.subjectId, "member");
    },
  };
}

/** Rows whose own parents don't matter to what a test reads. */
async function insertAlone(insert: (tx: typeof shared.admin) => Promise<unknown>) {
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await insert(tx as unknown as typeof shared.admin);
  });
}

/** The agent's requests during one live attempt. */
async function agentOf(input: {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  attemptId: string;
  turn: { id: string; executionGeneration: number };
}) {
  const { accountId, workspaceId, sessionId, attemptId, turn } = input;
  const claims = {
    sessionId,
    turnId: turn.id,
    attemptId,
    executionGeneration: turn.executionGeneration,
  };
  // Made anew for each request, which holds it to what the person may do.
  const newGrant = (): AccessGrant => ({
    accountId,
    workspaceId,
    subjectId: "worker:first-party-mcp",
    permissions: [...PERMISSIONS],
    principalKind: "agent_attempt",
    metadata: claims,
  });
  const workflowClient = {} as SessionWorkflowClient;
  const app = createApp({
    settings,
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient,
    objectStorage,
  } as never);
  const authorization = `Bearer ${await signDelegatedAccessToken(SECRET, {
    accountId,
    workspaceId,
    subjectId: "worker:first-party-mcp",
    permissions: PERMISSIONS,
    principalKind: "agent_attempt",
    ...claims,
    exp: Math.floor(Date.now() / 1000) + 3_600,
  })}`;
  const deps = { db: client.db, settings } as unknown as ApiRouteDeps;
  /** One tool call to a server built inside the request context the MCP route installs. */
  const callOn = async (
    build: (grant: AccessGrant) => Pick<McpServer, "connect">,
    name: string,
    args: Record<string, unknown>,
  ) => {
    const grant = newGrant();
    return await withAccessGrantSessionRlsContext(deps, grant, async () => {
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcp = new Client({ name: "person-left", version: "1" });
      await build(grant).connect(serverTransport);
      await mcp.connect(clientTransport);
      try {
        const result = await mcp.callTool({ name, arguments: args });
        const text = (result.content as Array<{ text?: string }>)[0]?.text ?? "";
        return { isError: Boolean(result.isError), text };
      } finally {
        await mcp.close();
      }
    });
  };
  return {
    /**
     * The same requests without the check that refuses them all, so that what
     * the readers below it hide on their own can be seen.
     */
    belowTheCheck: async <T>(read: () => Promise<T>) => {
      const check = spyOn(core, "limitGrantToTurnPerson").mockImplementation(() => undefined);
      try {
        return await read();
      } finally {
        check.mockRestore();
      }
    },
    /** What any first-party tool sees, in the request context the MCP route installs. */
    within: async <T>(read: (grant: AccessGrant) => Promise<T>) => {
      const grant = newGrant();
      return await withAccessGrantSessionRlsContext(deps, grant, async () => await read(grant));
    },
    /** One knowledge tool call. */
    call: async (name: string, args: Record<string, unknown>) =>
      await callOn(
        (grant) => {
          const server = new McpServer({ name: "person-left", version: "1" });
          registerKnowledgeEntryTools(server, deps, grant, sessionId);
          return server;
        },
        name,
        args,
      ),
    /** One call to a tool of the whole first-party server. */
    tool: async (name: string, args: Record<string, unknown>) =>
      await callOn(
        (grant) =>
          buildOpenGeniMcpServer(
            { ...deps, bus: new MemoryEventBus(), workflowClient, objectStorage } as ApiRouteDeps,
            { ...grant, metadata: { ...claims, firstPartyMcpTools: [name] } },
          ),
        name,
        args,
      ),
    /** The files a tool's own read finds, below the check on the whole request. */
    files: async () => {
      const owner = await fileOwnerContextForAgent(deps, newGrant(), "files:read");
      const { files } = await withSessionRlsActorContext(
        owner,
        async () =>
          await listFilesForSubject(client.db, {
            accountId,
            workspaceId,
            subjectId: "worker:first-party-mcp",
            limit: 50,
          }),
      );
      return files.map((file) => file.id).sort();
    },
    /** Whose the files are that the agent makes. */
    makesFilesFor: async () =>
      (await fileOwnerContextForAgent(deps, newGrant(), "files:upload")).privateFileOwnerSubjectId,
    /** One HTTP request through the whole API. */
    request: async (path: string, body?: unknown) => {
      const response = await app.request(`http://x/v1/workspaces/${workspaceId}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, text: await response.text() };
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Agent = Fixture["agent"];

const save = (expected: { entryId?: string; version?: number } = {}) => ({
  operationId: crypto.randomUUID(),
  ...(expected.entryId ? { entryId: expected.entryId } : {}),
  expectedVersion: expected.version ?? 0,
  entry: {
    kind: "fact",
    title: "New fact",
    content: "Renewals are yearly.",
    groupIds: [],
    evidence: [],
    relationships: [],
  },
});

const search = async (agent: Agent) =>
  await agent.call("knowledge_search", { query: "renewal", mode: "keyword" });

async function listed(agent: Agent) {
  const { status, text } = await agent.request("/files?limit=50");
  expect(status).toBe(200);
  return (JSON.parse(text) as { files: { id: string }[] }).files.map((file) => file.id).sort();
}

test.each(["suspend", "offboard", "remove"] as const)(
  "after %s, a chat that learns for the person reads and changes no Knowledge",
  async (kind) => {
    const f = await fixture("the person");
    const before = await search(f.agent);
    expect(before.text).toContain("PRIVATE_FACT");
    expect(before.text).toContain("SHARED_FACT");

    const agent = await f.leave(kind);
    for (const [name, args] of [
      ["knowledge_search", { query: "renewal", mode: "keyword" }],
      ["knowledge_get", { entryId: f.privateFact.entryId }],
      ["knowledge_get", { entryId: f.sharedFact.entryId }],
      ["knowledge_browse", {}],
      ["knowledge_save", save()],
      ["knowledge_save", save(f.privateFact)],
      [
        "knowledge_archive",
        {
          operationId: crypto.randomUUID(),
          entryId: f.privateFact.entryId,
          expectedVersion: f.privateFact.version,
        },
      ],
    ] as const) {
      const result = await agent.call(name, args);
      expect([name, result.isError, JSON.parse(result.text)]).toEqual([
        name,
        true,
        { error: { code: "knowledge_unavailable", message: PERSON_LEFT } },
      ]);
    }
    const http = await agent.request("/knowledge/entries");
    expect([http.status, http.text.includes(refusal("search documents"))]).toEqual([403, true]);
  },
);

test("their personal instructions are not read or changed; the workspace's still are", async () => {
  const f = await fixture("the person");
  const read = async (agent: Agent, target: unknown) =>
    await agent.call("instruction_policy_get", { target });
  expect((await read(f.agent, "personal")).text).toContain("PRIVATE_RULE");
  const agent = await f.leave("suspend");
  const personal = await read(agent, "personal");
  expect(personal.isError).toBe(true);
  expect(personal.text).toContain("no longer has access to this workspace");
  expect(personal.text).not.toContain("PRIVATE_RULE");
  const workspace = { kind: "policy", scope: "global", roleKey: null };
  expect((await read(agent, workspace)).isError).toBe(false);
  const saved = await agent.call("instruction_policy_save", {
    operationId: crypto.randomUUID(),
    target: workspace,
    editMode: "append",
    content: "Use metric units.",
    expectedCurrentRevisionId: null,
    expectedActivationVersion: 0,
    reason: "Test",
  });
  expect([saved.isError, saved.text.includes("outcome")]).toEqual([false, true]);
});

test("a chat that learns for the workspace never saw personal Knowledge and goes on", async () => {
  const f = await fixture("the workspace");
  const agent = await f.leave("suspend");
  for (const each of [f.agent, agent]) {
    if (each === f.agent) continue;
    const found = await search(each);
    expect(found.isError).toBe(false);
    expect(found.text).toContain("SHARED_FACT");
    expect(found.text).not.toContain("PRIVATE_FACT");
  }
  expect((await agent.call("knowledge_save", save())).isError).toBe(false);
});

test.each(["suspend", "offboard", "remove"] as const)(
  "after %s, no file is listed or opened for them, and a read below finds no private one",
  async (kind) => {
    const f = await fixture("the person");
    const { files, sessionId } = f;
    expect(await listed(f.agent)).toEqual(Object.values(files).sort());
    expect(await f.agent.files()).toEqual(Object.values(files).sort());

    const agent = await f.leave(kind);
    for (const [path, body] of [
      ["/files?limit=50"],
      [`/files/${files.private}`],
      [`/files/${files.private}/download-url`, {}],
      [`/files/${files.shared}`],
      [`/files/${files.attached}?sessionId=${sessionId}`],
    ] as const) {
      const { status, text } = await agent.request(path, body);
      expect([path, status, text.includes(refusal("open files"))]).toEqual([path, 403, true]);
    }
    expect(await agent.files()).toEqual([files.shared]);
  },
);

test("a private Slack chat lists its owner's files only while they have access, whoever it works for", async () => {
  const slackChat = async () => {
    const f = await fixture("the workspace");
    const id = crypto.randomUUID();
    await insertAlone(
      async (tx) =>
        await tx`insert into slack_interactions ${tx({
          id,
          account_id: f.accountId,
          workspace_id: f.workspaceId,
          connection_id: id,
          slack_team_id: "T",
          slack_channel_id: "D",
          slack_thread_ts: id,
          route_key: id,
          triggering_provider_event_id: id,
          owning_subject_id: f.person.subjectId,
          session_reservation_id: f.sessionId,
          visibility: "private",
        })}`,
    );
    return f;
  };
  const kept = await slackChat();
  expect(await listed(await kept.next(null, "colleague"))).toEqual(
    Object.values(kept.files).sort(),
  );
  const left = await slackChat();
  expect(await listed(await left.next("suspend", "colleague"))).toEqual([left.files.shared]);
});

test("a tool finds none of their private files, generated media and screenshots by id", async () => {
  const f = await fixture("the person");
  const { accountId, workspaceId, files } = f;
  for (const [key, id] of [files.private, files.shared].entries())
    await shared.admin`insert into generated_image_artifacts (artifact_id, account_id,
        workspace_id, session_id, settlement_key, tool_call_id, source_strategy, provider_id,
        provider_binding_hash, status, media_type, size_bytes, sha256, width, height,
        sandbox_path, ready_at)
      values (${id}, ${accountId}, ${workspaceId}, ${f.sessionId}, ${String(key).repeat(64)},
        'call', 'provider_adapter', 'fixture', ${"c".repeat(64)}, 'ready', 'image/png', 5,
        ${"a".repeat(64)}, 1, 1, ${`/workspace/generated-images/generated-image-${id}.png`}, now())`;
  const found = async (agent: Agent, id: string) =>
    await agent.within(async () => ({
      file: Boolean(await getFile(client.db, workspaceId, id)),
      image: Boolean(await getGeneratedImageArtifact(client.db, workspaceId, id)),
      images: (await getGeneratedImageArtifacts(client.db, workspaceId, [id])).length,
      video: Boolean(await getGeneratedVideoArtifact(client.db, workspaceId, id)),
    }));
  for (const id of [files.private, files.shared])
    await insertAlone(
      async (tx) =>
        await tx`insert into generated_video_artifacts (id, account_id, workspace_id,
          primary_file_id, operation_id, session_id, model_id, source_mode, prompt_digest,
          content_type, size_bytes, sha256, duration_millis, width, height, fps_milli,
          video_codec, has_audio, sandbox_filename)
        values (${id}, ${accountId}, ${workspaceId}, ${id}, ${crypto.randomUUID()},
          ${f.sessionId}, 'fixture', 'text', ${"b".repeat(64)}, 'video/mp4', 5,
          ${"a".repeat(64)}, 1000, 16, 16, 24000, 'h264', false, ${`generated-video-${id}.mp4`})`,
    );
  for (const id of [files.private, files.shared])
    await shared.admin`insert into retained_screenshot_artifacts (artifact_id, account_id,
        workspace_id, session_id, settlement_key, tool_call_id, tool_output_id, status,
        media_type, size_bytes, sha256, width, height, retention_expires_at, ready_at,
        quota_state)
      values (${id}, ${accountId}, ${workspaceId}, ${f.sessionId}, ${id}, 'call', ${id}, 'ready',
        'image/png', 5, ${"a".repeat(64)}, 1, 1, now() + interval '1 day', now(), 'ready')`;
  const there = { file: true, image: true, images: 1, video: true };
  expect(await found(f.agent, files.private)).toEqual(there);
  const agent = await f.leave("suspend");
  expect(await found(agent, files.private)).toEqual({
    file: false,
    image: false,
    images: 0,
    video: false,
  });
  expect(await found(agent, files.shared)).toEqual(there);
  // A screenshot's own route relies on PostgreSQL hiding the file.
  const screenshots = async () => [
    (await agent.request(`/sessions/${f.sessionId}/artifacts/${files.private}`)).status,
    (await agent.request(`/sessions/${f.sessionId}/artifacts/${files.shared}`)).status,
  ];
  expect(await screenshots()).toEqual([403, 403]);
  expect(await agent.belowTheCheck(screenshots)).toEqual([404, 200]);
});

test("the chat uploads nothing for them, and what it still makes stays private to them", async () => {
  const f = await fixture("the person");
  const agent = await f.leave("suspend");
  const upload = await agent.request("/files/uploads", {
    filename: "result.txt",
    contentType: "text/plain",
    sizeBytes: 5,
  });
  expect([upload.status, upload.text.includes(refusal("upload files"))]).toEqual([403, true]);
  expect(await agent.makesFilesFor()).toBe(f.person.subjectId);
});

test("their personal Skills are gone from every read of saved preferences, below the check too", async () => {
  const f = await fixture("the person");
  const { workspaceId, skills } = f;
  /** Which of the two each read answers with. */
  const read = async (agent: Agent) => {
    const shown = (text: string) =>
      Object.entries(skills)
        .filter(([, id]) => text.includes(id))
        .map(([name]) => name);
    const list = await agent.request("/preferences");
    const summary = await agent.request("/preferences/summary");
    const [frozen] = await shared.admin<
      { descriptors: { id: string; retrievalHandle: string }[] }[]
    >`select descriptors from preference_registry_snapshots
      where workspace_id = ${workspaceId} order by created_at desc limit 1`;
    const each = async (work: (id: string) => Promise<{ status: number }>) => ({
      theirs: (await work(skills.theirs)).status,
      shared: (await work(skills.shared)).status,
    });
    return {
      list: shown(list.text),
      summary: shown(summary.text),
      detail: await each(async (id) => await agent.request(`/preferences/${id}`)),
      content: await each(async (id) => {
        const { retrievalHandle } = frozen!.descriptors.find((descriptor) => descriptor.id === id)!;
        return await agent.request("/preferences/full-content", { retrievalHandle });
      }),
    };
  };
  const allowed = { theirs: 200, shared: 200 };
  expect(await read(f.agent)).toEqual({
    list: ["theirs", "shared"],
    summary: ["theirs", "shared"],
    detail: allowed,
    content: allowed,
  });
  const gone = { theirs: 404, shared: 200 };
  const agent = await f.leave("suspend");
  const refused = { theirs: 403, shared: 403 };
  expect(await read(agent)).toEqual({ list: [], summary: [], detail: refused, content: refused });
  expect(await agent.belowTheCheck(async () => await read(agent))).toEqual({
    list: ["shared"],
    summary: ["shared"],
    detail: gone,
    content: gone,
  });
});

/**
 * Two of everything with an audience: the person's Only me one and a shared
 * one. The shared schedule is a colleague's: the person's own are paused once
 * they leave.
 */
async function withAudiences(f: Fixture) {
  const scope = { accountId: f.accountId, workspaceId: f.workspaceId };
  const owner = f.person.subjectId;
  const make = async (name: string, isPrivate: boolean) => {
    const scheduler = isPrivate ? owner : f.colleague.subjectId;
    const { source } = await createEventSource(client.db, {
      ...scope,
      createdBySubjectId: scheduler,
      kind: "webhook",
      adapter: "standard",
      name: `${name}_SOURCE`,
      ownerSubjectId: scheduler,
      visibility: isPrivate ? "private" : "workspace",
      secretEncrypted: "encrypted-secret",
    });
    const { agent } = await createAgent(client.db, scope, {
      visibility: isPrivate ? "private" : "workspace",
      ownerSubjectId: isPrivate ? owner : null,
      name: `${name}_AGENT`,
      description: "",
      avatar: null,
      instructions: `${name}_AGENT_INSTRUCTIONS`,
      firstMessage: "",
      memoryEnabled: false,
      origin: "bot_template",
      sourceSessionId: null,
      createdBySubjectId: owner,
      maxPerWorkspace: 500,
    });
    const task = await createScheduledTask(client.db, {
      ...scope,
      name: `${name}_TASK`,
      status: "active",
      schedule: { type: "manual" },
      temporalScheduleId: crypto.randomUUID(),
      runMode: "existing_session",
      overlapPolicy: "skip",
      targetSessionId: f.sessionId,
      agentConfig: { prompt: `${name}_PROMPT`, resources: [], tools: [], metadata: {} },
      createdBy: { kind: "subject", subjectId: scheduler },
      visibility: isPrivate ? "user_private" : "workspace_shared",
      metadata: {},
    });
    await setScheduledTaskEvents(client.db, {
      ...scope,
      taskId: task.id,
      triggers: [
        { sourceId: source.id, eventTypes: ["*"], conditions: [], includeOwnEvents: false },
      ],
    });
    const siteId = crypto.randomUUID();
    await createWorkspaceArtifact(client.db, {
      ...scope,
      artifactId: siteId,
      slug: `site-${siteId}`,
      title: `${name}_SITE`,
      description: null,
      visibility: isPrivate ? "user_private" : "workspace_shared",
      ownerSubjectId: owner,
      actorSubjectId: owner,
      operationKey: crypto.randomUUID(),
      contentKey: `sites/${siteId}`,
      contentSha256: "1".repeat(64),
      sizeBytes: 5,
      sourceKey: null,
      sourceSha256: null,
      sourceSizeBytes: null,
      sourceSessionId: null,
      sourceTurnId: null,
      sourceAttemptId: null,
      sourceExecutionGeneration: null,
      persistContent: async () => {},
    } as never);
    await shared.admin`update workspace_artifacts set package_id = ${siteId}
      where id = ${siteId}`;
    await createRecording(client.db, {
      ...scope,
      subjectId: owner,
      recordingId: crypto.randomUUID(),
      title: `${name}_MEETING`,
      visibility: isPrivate ? "private" : "workspace",
      tracks: [{ trackNumber: 0, source: "microphone", mimeType: "audio/webm" }],
    });
    return { sourceId: source.id, agentId: agent.id, taskId: task.id, siteId };
  };
  const theirs = await make("PRIVATE", true);
  const open = await make("SHARED", false);
  /** Every read that names or opens one of them, and whether the agent got it. */
  const read = async (agent: Agent) => {
    const seen: Record<string, string> = {};
    const note = (at: string, text: string) => {
      seen[at] = ["PRIVATE", "SHARED"].filter((name) => text.includes(`${name}_`)).join("+");
    };
    for (const path of [
      "/scheduled-tasks",
      "/agents",
      "/bot-templates",
      "/event-sources",
      "/published-artifacts",
      "/artifact-catalog?kind=site",
      "/app-packages/status",
      `/sessions/${f.sessionId}`,
      "/sessions",
    ]) {
      const { status, text } = await agent.request(path);
      expect([path, status, status === 200 ? "" : text]).toEqual([path, 200, ""]);
      note(path, text);
    }
    for (const things of [theirs, open]) {
      const whose = things === theirs ? "private" : "shared";
      for (const [what, path] of [
        ["schedule", `/scheduled-tasks/${things.taskId}`],
        ["schedule runs", `/scheduled-tasks/${things.taskId}/runs`],
        ["agent", `/agents/${things.agentId}`],
        ["agent revisions", `/agents/${things.agentId}/revisions`],
        ["event source", `/event-sources/${things.sourceId}`],
        ["Site", `/published-artifacts/${things.siteId}`],
      ] as const) {
        seen[`${whose} ${what}`] = String((await agent.request(path)).status);
      }
      const task = await agent.tool("scheduled_tasks_get", { id: things.taskId, promptOffset: 0 });
      seen[`${whose} prompt`] = String(task.text.includes("_PROMPT"));
      const source = await agent.tool("event_sources_list", { sourceId: things.sourceId });
      seen[`${whose} event types`] = String(!source.isError);
    }
    note("meetings_search", (await agent.tool("meetings_search", {})).text);
    note("scheduled_tasks_list", (await agent.tool("scheduled_tasks_list", {})).text);
    const sources = JSON.parse((await agent.tool("event_sources_list", {})).text);
    note("event_sources_list", JSON.stringify(sources));
    // Sources of their own that need no setup, such as This workspace.
    seen["private sources to add"] = String("readyToAdd" in sources);
    return seen;
  };
  /** Each of them asked for over HTTP is refused, the shared ones too. */
  const refused = async (agent: Agent) => {
    for (const path of [
      "/scheduled-tasks",
      `/scheduled-tasks/${open.taskId}`,
      `/agents/${open.agentId}`,
      `/event-sources/${open.sourceId}`,
      `/published-artifacts/${open.siteId}`,
      `/sessions/${f.sessionId}`,
    ]) {
      const { status, text } = await agent.request(path);
      const says = text.includes("The person this turn works for doesn't have permission to ");
      expect([path, status, says]).toEqual([path, 403, true]);
    }
  };
  return { theirs, open, read, refused };
}

test.each(["suspend", "offboard"] as const)(
  "after %s, their Only me schedules, agents, event sources and Sites are closed, and below the check the shared ones are not",
  async (kind) => {
    const f = await fixture("the workspace");
    const things = await withAudiences(f);
    const before = await things.read(f.agent);
    expect(new Set(Object.values(before))).toEqual(new Set(["PRIVATE+SHARED", "200", "true"]));

    const agent = await f.leave(kind);
    await things.refused(agent);
    const after = await agent.belowTheCheck(async () => await things.read(agent));
    const expected = Object.fromEntries(
      Object.entries(before).map(([at, value]) => [
        at,
        value === "PRIVATE+SHARED"
          ? "SHARED"
          : at.startsWith("private")
            ? value === "true"
              ? "false"
              : "404"
            : value,
      ]),
    );
    expect(after).toEqual(expected);
    if (kind === "suspend") {
      await f.comeBack();
      // Their own schedules were paused when they left, so the chat waits for none of them.
      expect(await things.read(agent)).toEqual({
        ...before,
        [`/sessions/${f.sessionId}`]: "SHARED",
        "/sessions": "SHARED",
      });
    }
  },
);

test("removed from only the workspace, a chat names none of their Only me schedules it waits for", async () => {
  const f = await fixture("the workspace");
  const things = await withAudiences(f);
  // Unlike the other two, this leaves their schedules active.
  await shared.admin`delete from workspace_memberships
    where workspace_id = ${f.workspaceId} and subject_id = ${f.person.subjectId}`;
  await things.refused(f.agent);
  const after = await f.agent.belowTheCheck(async () => await things.read(f.agent));
  expect([after[`/sessions/${f.sessionId}`], after["/sessions"]]).toEqual(["SHARED", "SHARED"]);
});

/** The chat becomes the person's own Only me chat. */
const makeOnlyMe = async (f: Fixture) =>
  await insertAlone(
    (tx) => tx`update sessions set visibility = 'user_private',
        owner_subject_id = ${f.person.subjectId}, owner_organization_membership_id = ${f.person.membershipId}
      where id = ${f.sessionId}`,
  );

test("their own chat goes on without their Only me agents, and with the shared ones", async () => {
  const f = await fixture("the person");
  const { theirs, open } = await withAudiences(f);
  const delegate = async (agent: Agent, name: string) =>
    await agent.within(async () => {
      const state = await getSessionAgentMemoryState(client.db, {
        workspaceId: f.workspaceId,
        sessionId: f.sessionId,
      });
      const found = await resolveDelegationAgent(
        { db: client.db },
        {
          accountId: f.accountId,
          workspaceId: f.workspaceId,
          subjectId: "worker:first-party-mcp",
          permissions: PERMISSIONS,
        },
        f.workspaceId,
        name,
        state?.chat ?? null,
      );
      return found.ok ? found.agent.id : found.code;
    });
  await makeOnlyMe(f);
  expect(await delegate(f.agent, "PRIVATE_AGENT")).toBe(theirs.agentId);
  // Removed from this workspace only: the organization still lets the chat run.
  await shared.admin`delete from workspace_memberships
    where workspace_id = ${f.workspaceId} and subject_id = ${f.person.subjectId}`;
  expect(await delegate(f.agent, "PRIVATE_AGENT")).toBe("agent_not_found");
  expect(await delegate(f.agent, "SHARED_AGENT")).toBe(open.agentId);
});

test("what work that goes on makes from an Only me file of theirs stays theirs and Only me", async () => {
  const f = await fixture("the workspace");
  const agent = await f.leave("suspend");
  // Made in a shared chat from an Only me file of theirs.
  const audience = await agent.within(
    async (grant) =>
      await resolveNewArtifactAudience({
        db: client.db,
        settings,
        grant,
        viewer: await siteViewerForGrant(client.db, grant),
        requested: undefined,
        sourceSessionId: f.sessionId,
        sourcePrivate: true,
        noun: "document",
      }),
  );
  expect(audience).toEqual({ visibility: "user_private", ownerSubjectId: f.person.subjectId });
});
