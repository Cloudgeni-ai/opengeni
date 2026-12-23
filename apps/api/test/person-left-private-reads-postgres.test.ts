import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { signDelegatedAccessToken, type AccessGrant, type Permission } from "@opengeni/contracts";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import {
  acceptSessionFileAttachments,
  addSessionSystemUpdate,
  appendSessionEvents,
  applySkillLifecycle,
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
  getGeneratedVideoArtifact,
  initializeSessionStartAtomically,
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
setDefaultTimeout(180_000);
const SECRET = "person-left-test-secret";
const PERSON_LEFT =
  "The person this task works for no longer has access to this workspace, so Knowledge can't be read or changed in this chat.";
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
        '["sessions:read","sessions:control"]'::jsonb)`;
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
  const next = async (kind: "suspend" | "offboard" | null, worksFor: "person" | "colleague") => {
    await settle(theirs);
    if (kind) {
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
    files,
    skills,
    privateFact,
    sharedFact,
    next,
    agent: await agentOf({ ...scope, sessionId, ...theirs }),
    leave: async (kind: "suspend" | "offboard") => await next(kind, "person"),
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
    // The same over HTTP.
    const http = await agent.request("/knowledge/entries");
    expect([http.status, http.text.includes(PERSON_LEFT)]).toEqual([403, true]);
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
  "after %s, their private files are neither listed nor named, and shared ones still are",
  async (kind) => {
    const f = await fixture("the person");
    const { files, sessionId } = f;
    expect(await listed(f.agent)).toEqual(Object.values(files).sort());

    const agent = await f.leave(kind);
    expect(await listed(agent)).toEqual([files.shared]);
    const status = async (path: string, body?: unknown) => (await agent.request(path, body)).status;
    expect(await status(`/files/${files.private}`)).toBe(404);
    expect(await status(`/files/${files.private}/download-url`, {})).toBe(404);
    expect(await status(`/files/${files.shared}`)).toBe(200);
    expect(await status(`/files/${files.shared}/download-url`, {})).toBe(200);
    // What they attached to this chat stays readable through the chat.
    expect(await status(`/files/${files.attached}?sessionId=${sessionId}`)).toBe(200);
    expect(await status(`/files/${files.private}?sessionId=${sessionId}`)).toBe(404);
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
  const screenshot = async (from: Agent, id: string) =>
    (await from.request(`/sessions/${f.sessionId}/artifacts/${id}`)).status;
  expect([await screenshot(agent, files.private), await screenshot(agent, files.shared)]).toEqual([
    404, 200,
  ]);
});

test("a file the chat still makes is private to them, and can be finished", async () => {
  const f = await fixture("the person");
  const agent = await f.leave("suspend");
  const begun = await agent.request("/files/uploads", {
    filename: "result.txt",
    contentType: "text/plain",
    sizeBytes: 5,
  });
  expect([begun.status, begun.text]).toEqual([201, expect.any(String)]);
  const upload = JSON.parse(begun.text) as { uploadId: string; fileId: string };
  const finished = await agent.request(`/files/uploads/${upload.uploadId}/complete`, {});
  expect([finished.status, finished.text]).toEqual([200, expect.any(String)]);
  const [row] = await shared.admin`select private_owner_subject_ids as owners, status
    from files where id = ${upload.fileId}`;
  expect(row).toEqual({ owners: [f.person.subjectId], status: "ready" });
  expect(await listed(agent)).toEqual([f.files.shared]);
});

test("their personal Skills are gone from every read of saved preferences", async () => {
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
  expect(await read(await f.leave("suspend"))).toEqual({
    list: ["shared"],
    summary: ["shared"],
    detail: gone,
    content: gone,
  });
});
