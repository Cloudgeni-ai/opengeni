import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AccessGrant } from "@opengeni/contracts";
import { LEARNING_REFUSAL_META_KEY } from "@opengeni/contracts/learning-refusal";
import {
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getAgentLearningSettings,
  getPersonalInstructions,
  initializeSessionStartAtomically,
  saveAgentLearningSettings,
  saveKnowledgeEntry,
  savePersonalInstructions,
  type KnowledgeContext,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import type { ApiRouteDeps } from "@opengeni/core";
import { registerKnowledgeEntryTools } from "../src/mcp/knowledge-entries";

// A workspace instruction an agent saves from a chat that learns for its person
// is governed by the stricter of the chat's and the workspace's Instructions
// mode. A refusal carries a content-free `_meta` fact the model never sees, so
// the timeline tells the person it was not saved.
let shared: SharedTestDatabase | null = null;
let app: ReturnType<typeof createDb> | null = null;
beforeAll(async () => {
  shared = await acquireSharedTestDatabase("learning-refusal-meta");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  app = createDb(shared.appUrl, { max: 4 });
}, 180_000);
afterAll(async () => {
  await app?.close();
  await shared?.release();
}, 60_000);

type Mode = "automatic" | "review_first" | "off";

async function liveAgent(
  db: ReturnType<typeof createDb>["db"],
  learning: "personal" | "workspace",
  modes: { personal?: Mode; workspace?: Mode } = {},
  knowledgeModes: { personal?: Mode; workspace?: Mode } = {},
) {
  const suffix = crypto.randomUUID();
  const subjectId = `user:learning-refusal-${suffix}`;
  const grant = (
    await bootstrapWorkspace(db, {
      accountExternalSource: "learning-refusal-test",
      accountExternalId: suffix,
      accountName: "Test",
      workspaceExternalSource: "learning-refusal-test",
      workspaceExternalId: suffix,
      workspaceName: "Test",
      subjectId,
    })
  ).workspaceGrants[0]!;
  const accountId = grant.accountId;
  const workspaceId = grant.workspaceId!;
  const human: KnowledgeContext = {
    accountId,
    workspaceId,
    actor: {
      kind: "human",
      principalKind: "human_session",
      subjectId,
      writeScopes: ["workspace", "personal"],
      settingsScopes: ["workspace", "personal"],
      review: true,
    },
  };
  // Settings saved before the chat's turn is accepted govern that turn.
  for (const scope of ["workspace", "personal"] as const) {
    if (!modes[scope] && !knowledgeModes[scope]) continue;
    const current = await getAgentLearningSettings(db, human, scope);
    await saveAgentLearningSettings(db, human, {
      scope,
      operationId: crypto.randomUUID(),
      expectedVersion: current.version,
      settings: {
        knowledge: knowledgeModes[scope] ?? "automatic",
        instructions: modes[scope] ?? "review_first",
        skills: "review_first",
      },
    });
  }
  // A shared fact the person may later correct from a private chat.
  const sharedFact = await saveKnowledgeEntry(db, human, {
    operationId: crypto.randomUUID(),
    entryId: crypto.randomUUID(),
    expectedVersion: 0,
    scope: "workspace",
    entry: {
      kind: "fact",
      title: "Renewal terms",
      content: "Renewals are yearly.",
      groupIds: [],
      evidence: [],
      relationships: [],
    },
  });
  const session = await createSession(db, {
    accountId,
    workspaceId,
    // A chat using personal memory saves what it learns only for its person,
    // like a private chat.
    ...(learning === "personal" ? { memoryScope: "user" as const } : {}),
    createdBy: { kind: "subject" as const, subjectId },
    initialMessage: "Always remember this rule",
    resources: [],
    metadata: {},
    model: "scripted",
    reasoningEffort: "low",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(db, {
    accountId,
    workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(db, workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: suffix,
    attemptId,
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error("Could not claim fixture turn");
  const agentGrant: AccessGrant = {
    ...grant,
    principalKind: "agent_attempt",
    metadata: {
      sessionId: session.id,
      turnId: claim.turn.id,
      attemptId,
      executionGeneration: claim.turn.executionGeneration,
    },
  };
  const server = new McpServer({ name: "learning-refusal", version: "1" });
  registerKnowledgeEntryTools(
    server,
    {
      db,
      settings: testSettings({ sandboxBackend: "none", mcpServers: [] }),
    } as unknown as ApiRouteDeps,
    agentGrant,
    session.id,
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "learning-refusal", version: "1" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return Object.assign(client, { sharedFact, accountId, workspaceId, subjectId });
}

const correctSharedFact = (client: Awaited<ReturnType<typeof liveAgent>>) => ({
  name: "knowledge_save",
  arguments: {
    operationId: crypto.randomUUID(),
    entryId: client.sharedFact.entryId,
    expectedVersion: client.sharedFact.version,
    entry: {
      kind: "fact",
      title: "Renewal terms",
      content: "Renewals are yearly, with 60 days' notice.",
      groupIds: [],
      evidence: [],
      relationships: [],
    },
  },
});

const appendRule = () => ({
  name: "instruction_policy_save",
  arguments: {
    operationId: crypto.randomUUID(),
    target: { kind: "policy", scope: "global", roleKey: null },
    editMode: "append",
    content: "Always use metric units in reports.",
    expectedCurrentRevisionId: null,
    expectedActivationVersion: 0,
    reason: "The person asked to always remember it",
  },
});

describe("learning refusal facts", () => {
  test("a workspace instruction from a chat that learns for its person waits for workspace review", async () => {
    if (!app || !shared) return;
    const client = await liveAgent(app.db, "personal", {
      personal: "automatic",
      workspace: "review_first",
    });
    try {
      const result = await client.callTool(appendRule());
      expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
      expect(JSON.stringify(result)).toMatch(/outcome[^a-z]*pending/);
      expect(result._meta?.[LEARNING_REFUSAL_META_KEY]).toBeUndefined();
    } finally {
      await client.close();
    }
  }, 120_000);

  test("a workspace instruction from a chat that learns for its person publishes when both modes are Automatic", async () => {
    if (!app || !shared) return;
    const client = await liveAgent(app.db, "personal", {
      personal: "automatic",
      workspace: "automatic",
    });
    try {
      const result = await client.callTool(appendRule());
      expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
      expect(JSON.stringify(result)).toMatch(/outcome[^a-z]*published/);
    } finally {
      await client.close();
    }
  }, 120_000);

  test("the workspace's Off refuses an instruction from a chat that learns for its person", async () => {
    if (!app || !shared) return;
    const client = await liveAgent(app.db, "personal", { personal: "automatic", workspace: "off" });
    try {
      const result = await client.callTool(appendRule());
      expect(result.isError).toBe(true);
      const text = (result.content as Array<{ text?: string }>)[0]?.text ?? "";
      const { message } = (JSON.parse(text) as { error: { message: string } }).error;
      expect(message).toContain("Nothing was saved");
      expect(message).toContain("Agent learning for workspace instructions is Off");
      // The agent is asked to tell the person, never discouraged from it.
      expect(message).toContain("Tell the person in your reply that it was not saved");
      expect(message).not.toMatch(/ask for (an )?approval/iu);
      expect(result._meta?.[LEARNING_REFUSAL_META_KEY]).toEqual({
        destination: "instruction",
        reason: "learning_off",
      });
    } finally {
      await client.close();
    }
  }, 120_000);

  test("a private chat corrects shared Knowledge under the stricter Knowledge mode", async () => {
    if (!app || !shared) return;
    const published = await liveAgent(
      app.db,
      "personal",
      {},
      { personal: "automatic", workspace: "automatic" },
    );
    const pending = await liveAgent(
      app.db,
      "personal",
      {},
      { personal: "automatic", workspace: "review_first" },
    );
    const off = await liveAgent(
      app.db,
      "personal",
      {},
      { personal: "automatic", workspace: "off" },
    );
    try {
      const applied = await published.callTool(correctSharedFact(published));
      expect(applied.isError, JSON.stringify(applied.content)).toBeFalsy();
      expect(JSON.stringify(applied)).toMatch(/outcome[^a-z]*published/);
      const proposed = await pending.callTool(correctSharedFact(pending));
      expect(proposed.isError, JSON.stringify(proposed.content)).toBeFalsy();
      expect(JSON.stringify(proposed)).toMatch(/outcome[^a-z]*pending/);
      // A new entry the agent explicitly saves for everyone.
      const chosen = await pending.callTool({
        name: "knowledge_save",
        arguments: {
          operationId: crypto.randomUUID(),
          expectedVersion: 0,
          scope: "workspace",
          entry: {
            kind: "fact",
            title: "Support hours",
            content: "Support answers on weekdays.",
            groupIds: [],
            evidence: [],
            relationships: [],
          },
        },
      });
      expect(chosen.isError, JSON.stringify(chosen.content)).toBeFalsy();
      // Pending: the workspace's Review first applied, not the chat's Automatic.
      expect(JSON.stringify(chosen)).toMatch(/outcome[^a-z]*pending/);
      const refused = await off.callTool(correctSharedFact(off));
      expect(refused.isError).toBe(true);
      expect(refused._meta?.[LEARNING_REFUSAL_META_KEY]).toEqual({
        destination: "knowledge",
        reason: "learning_off",
      });
    } finally {
      await Promise.all([published.close(), pending.close(), off.close()]);
    }
  }, 180_000);

  test("citing personal evidence in a shared save is a correction for the agent, not a notice", async () => {
    if (!app || !shared) return;
    const client = await liveAgent(
      app.db,
      "personal",
      {},
      { personal: "automatic", workspace: "automatic" },
    );
    const fact = (content: string) => ({
      kind: "fact",
      title: "Units",
      content,
      groupIds: [],
      relationships: [],
    });
    try {
      const saved = await client.callTool({
        name: "knowledge_save",
        arguments: {
          operationId: crypto.randomUUID(),
          expectedVersion: 0,
          entry: { ...fact("The person asked for metric units."), evidence: [] },
        },
      });
      expect(saved.isError, JSON.stringify(saved.content)).toBeFalsy();
      const personal = JSON.parse((saved.content as Array<{ text: string }>)[0]!.text) as {
        entryId: string;
        revisionId: string;
      };
      const result = await client.callTool({
        name: "knowledge_save",
        arguments: {
          operationId: crypto.randomUUID(),
          expectedVersion: 0,
          scope: "workspace",
          entry: {
            ...fact("Reports use metric units."),
            evidence: [{ entryId: personal.entryId, revisionId: personal.revisionId }],
          },
        },
      });
      expect(result.isError).toBe(true);
      const text = (result.content as Array<{ text?: string }>)[0]?.text ?? "";
      expect(text).toContain("Nothing was saved");
      expect(text).toContain("Retry without it");
      expect(text).not.toContain("isn't allowed");
      expect(result._meta?.[LEARNING_REFUSAL_META_KEY]).toBeUndefined();
    } finally {
      await client.close();
    }
  }, 120_000);

  test("a private file cited as the source of a shared entry is a correction, not a notice", async () => {
    if (!app || !shared) return;
    const client = await liveAgent(
      app.db,
      "personal",
      {},
      { personal: "automatic", workspace: "automatic" },
    );
    // A ready artifact only the person can open.
    const fileId = crypto.randomUUID();
    await shared.admin`
      INSERT INTO files(id,account_id,workspace_id,status,filename,safe_filename,content_type,
        size_bytes,bucket,object_key,private_owner_subject_ids)
      VALUES(${fileId},${client.accountId},${client.workspaceId},'ready','Notes.md','Notes.md',
        'text/markdown',5,'test',${fileId},${[client.subjectId]})`;
    const source = (scope: "workspace" | null) => ({
      name: "knowledge_save",
      arguments: {
        operationId: crypto.randomUUID(),
        expectedVersion: 0,
        ...(scope ? { scope } : {}),
        entry: {
          kind: "source",
          title: "Notes.md",
          content: "Meeting notes.",
          source: { kind: "file", fileId },
          groupIds: [],
          evidence: [],
          relationships: [],
        },
      },
    });
    try {
      const refused = await client.callTool(source("workspace"));
      expect(refused.isError).toBe(true);
      const text = (refused.content as Array<{ text?: string }>)[0]?.text ?? "";
      const { code, message } = (JSON.parse(text) as { error: { code: string; message: string } })
        .error;
      expect(code).toBe("42501");
      // The agent learns what to change: personal scope, a source readers
      // can open, or the finding without the file.
      expect(message).toContain("Nothing was saved");
      expect(message).toContain("private to its owner");
      expect(message).toContain("save without scope");
      expect(message).toContain("without the file");
      expect(message).not.toContain("isn't allowed");
      expect(message).not.toContain("Tell the person");
      // No refusal notice for the person: nothing they need to act on.
      expect(refused._meta?.[LEARNING_REFUSAL_META_KEY]).toBeUndefined();
      // The corrected save, in the person's own Knowledge, succeeds.
      const saved = await client.callTool(source(null));
      expect(saved.isError, JSON.stringify(saved.content)).toBeFalsy();
      expect(JSON.stringify(saved)).toMatch(/outcome[^a-z]*published/);
      expect(saved._meta?.[LEARNING_REFUSAL_META_KEY]).toBeUndefined();
    } finally {
      await client.close();
    }
  }, 120_000);

  test("a saved instruction carries no refusal fact", async () => {
    if (!app || !shared) return;
    const client = await liveAgent(app.db, "workspace");
    try {
      const result = await client.callTool(appendRule());
      expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
      expect(result._meta?.[LEARNING_REFUSAL_META_KEY]).toBeUndefined();
    } finally {
      await client.close();
    }
  }, 120_000);
});

describe("personal instructions of a person who lost access", () => {
  test("the agent's tools neither show nor change them", async () => {
    if (!app || !shared) return;
    const client = await liveAgent(app.db, "personal", { personal: "automatic" });
    try {
      const { accountId, workspaceId, subjectId } = client;
      await savePersonalInstructions(app.db, {
        accountId,
        workspaceId,
        subjectId,
        content: "PRIVATE_RULE",
        expectedVersion: 0,
        source: "human",
        status: "applied",
      });
      const read = async () =>
        await client.callTool({
          name: "instruction_policy_get",
          arguments: { target: "personal" },
        });
      const { revisionId } = await getPersonalInstructions(app.db, { workspaceId, subjectId });
      const save = async () =>
        await client.callTool({
          name: "instruction_policy_save",
          arguments: {
            operationId: crypto.randomUUID(),
            target: "personal",
            editMode: "append",
            content: "ADDED_RULE",
            expectedCurrentRevisionId: revisionId,
            expectedActivationVersion: 1,
            reason: "The person asked to always remember it",
          },
        });
      expect(JSON.stringify(await read())).toContain("PRIVATE_RULE");

      await shared.admin`
        insert into organization_memberships (account_id, subject_id, status)
        values (${accountId}, ${subjectId}, 'suspended')`;
      for (const result of [await read(), await save()]) {
        expect(result.isError, JSON.stringify(result.content)).toBe(true);
        expect(JSON.stringify(result.content)).toContain("personal_instructions_unavailable");
        expect(JSON.stringify(result.content)).toContain("no longer has access");
        expect(JSON.stringify(result)).not.toContain("PRIVATE_RULE");
      }
      expect(await getPersonalInstructions(app.db, { workspaceId, subjectId })).toMatchObject({
        content: "PRIVATE_RULE",
        version: 1,
      });
    } finally {
      await client.close();
    }
  }, 120_000);
});
