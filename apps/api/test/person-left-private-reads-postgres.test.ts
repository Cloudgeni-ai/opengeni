import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { signDelegatedAccessToken, type AccessGrant, type Permission } from "@opengeni/contracts";
import {
  fileOwnerContextForAgent,
  type ApiRouteDeps,
  type SessionWorkflowClient,
} from "@opengeni/core";
import {
  acceptSessionFileAttachments,
  addSessionSystemUpdate,
  appendSessionEvents,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  completeFileUpload,
  createDb,
  createFileUpload,
  createSession,
  getFile,
  getGeneratedImageArtifact,
  getGeneratedImageArtifacts,
  initializeSessionStartAtomically,
  listFilesForSubject,
  saveKnowledgeEntry,
  savePersonalInstructions,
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
import { createApp } from "../src/app";
import { registerKnowledgeEntryTools } from "../src/mcp/knowledge-entries";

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
    await shared.admin`insert into workspace_memberships
        (account_id, workspace_id, subject_id, role, permissions)
      values (${scope.accountId}, ${scope.workspaceId}, ${subjectId}, ${role},
        ${shared.admin.json(PERMISSIONS)})`;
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
  await settle(await claim());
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

  return {
    ...scope,
    sessionId,
    person,
    files,
    privateFact,
    sharedFact,
    agent: await agentOf({ ...scope, sessionId, ...theirs }),
    /** The person loses access; then a child of theirs reports to the chat. */
    leave: async (kind: "suspend" | "offboard") => {
      await settle(theirs);
      const operationId = crypto.randomUUID();
      await updateOrganizationMember(client.db, {
        organizationId: scope.accountId,
        actorSubjectId: colleague.subjectId,
        operationId,
        membershipId: person.membershipId,
        transition: { kind, expectedAuthorizationRevision: 1, operationId },
      });
      const childSessionId = crypto.randomUUID();
      await addSessionSystemUpdate(client.db, {
        ...scope,
        sessionId,
        kind: "child_terminal_result",
        classification: "success",
        sourceId: childSessionId,
        dedupeKey: `result:${childSessionId}`,
        summary: "Child finished",
        payload: { type: "child_terminal_result", childSessionId, status: "idle" },
        lineage: { parentSessionId: sessionId, childSessionId, parentTurnId: theirs.turn.id },
        personalConnectionDelegations: [],
      });
      const next = await claim();
      // The turn still names whom it works for.
      expect(next.turn.initiatingHumanSubjectId).toBe(person.subjectId);
      return await agentOf({ ...scope, sessionId, ...next });
    },
  };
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
  const grant: AccessGrant = {
    accountId,
    workspaceId,
    subjectId: "worker:first-party-mcp",
    permissions: PERMISSIONS,
    principalKind: "agent_attempt",
    metadata: claims,
  };
  const app = createApp({
    settings,
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {} as SessionWorkflowClient,
    objectStorage,
  } as never);
  const authorization = `Bearer ${await signDelegatedAccessToken(SECRET, {
    accountId,
    workspaceId,
    subjectId: grant.subjectId,
    permissions: PERMISSIONS,
    principalKind: "agent_attempt",
    ...claims,
    exp: Math.floor(Date.now() / 1000) + 3_600,
  })}`;
  const deps = { db: client.db, settings } as unknown as ApiRouteDeps;
  return {
    /** What any first-party tool sees, in the request context the MCP route installs. */
    within: async <T>(read: () => Promise<T>) =>
      await withAccessGrantSessionRlsContext(deps, grant, read),
    /** One tool call inside the request context the MCP route installs. */
    call: async (name: string, args: Record<string, unknown>) =>
      await withAccessGrantSessionRlsContext(deps, grant, async () => {
        const server = new McpServer({ name: "person-left", version: "1" });
        registerKnowledgeEntryTools(server, deps, grant, sessionId);
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const mcp = new Client({ name: "person-left", version: "1" });
        await server.connect(serverTransport);
        await mcp.connect(clientTransport);
        try {
          const result = await mcp.callTool({ name, arguments: args });
          const text = (result.content as Array<{ text?: string }>)[0]?.text ?? "";
          return { isError: Boolean(result.isError), text };
        } finally {
          await mcp.close();
        }
      }),
    /** The files a tool's own read finds, below the check on the whole request. */
    files: async () => {
      const owner = await fileOwnerContextForAgent(deps, grant, "files:read");
      const { files } = await withSessionRlsActorContext(
        owner,
        async () =>
          await listFilesForSubject(client.db, {
            accountId,
            workspaceId,
            subjectId: grant.subjectId,
            limit: 50,
          }),
      );
      return files.map((file) => file.id).sort();
    },
    /** Whose the files are that the agent makes. */
    makesFilesFor: async () =>
      (await fileOwnerContextForAgent(deps, grant, "files:upload")).privateFileOwnerSubjectId,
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

test.each(["suspend", "offboard"] as const)(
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

test.each(["suspend", "offboard"] as const)(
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

test("a tool finds none of their private files and generated images by id", async () => {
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
    }));
  const there = { file: true, image: true, images: 1 };
  expect(await found(f.agent, files.private)).toEqual(there);
  const agent = await f.leave("suspend");
  expect(await found(agent, files.private)).toEqual({ file: false, image: false, images: 0 });
  expect(await found(agent, files.shared)).toEqual(there);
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
