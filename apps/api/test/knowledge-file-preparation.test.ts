import {
  DocumentTooLargeToReadError,
  LiteParseDocumentParser,
  type DocumentParser,
} from "@opengeni/documents";
import { readdirSync, readFileSync } from "node:fs";
import { apiDocumentParserOptions, documentReadingBytes } from "../src/document-reading";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerKnowledgeEntryTools } from "../src/mcp/knowledge-entries";
import { ApiHttpError } from "../src/http/api-error";
import { registerFileRoutes } from "../src/routes/files";
import { registerDocumentRoutes } from "../src/routes/documents";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import {
  signDelegatedAccessToken,
  type KnowledgeFilePreparationResult,
  type FirstPartyMcpToolName,
} from "@opengeni/contracts";
import {
  archiveKnowledgeEntry,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  completeFileUpload,
  createDb,
  createFileUpload,
  createSession,
  initializeSessionStartAtomically,
  saveAgentLearningSettings,
  withSessionRlsActorContext,
  type KnowledgeContext,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  deleteKnowledgeFileText,
  KNOWLEDGE_FILE_PARSER_VERSION,
  KNOWLEDGE_FILE_READ_ATTEMPTS,
  KNOWLEDGE_FILE_READ_MS,
  prepareKnowledgeFile,
  runKnowledgeFileRead,
  type ApiRouteDeps,
  type KnowledgeFileReadInput,
} from "@opengeni/core";
import { WORKFLOW_ACTIVITY_OPTIONS } from "@opengeni/core/workflow-activity-options";
import type { ObjectStorage } from "@opengeni/storage";
import { registerKnowledgeRoutes } from "../src/routes/knowledge";

type KnowledgeFileDeps = Parameters<typeof prepareKnowledgeFile>[0];

const SECRET = "knowledge-file-preparation-test";
let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const database = await acquireSharedTestDatabase("knowledge-file-preparation");
  if (!database) throw new Error("Knowledge source verification requires PostgreSQL");
  shared = database;
  client = createDb(shared.appUrl, { max: 4 });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function fixture(
  mode: "automatic" | "review_first" | "off" = "automatic",
  contentType = "application/pdf",
  parser?: LiteParseDocumentParser,
) {
  const id = crypto.randomUUID();
  const subjectId = `user:${id}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: id,
    accountName: "Knowledge files",
    workspaceExternalSource: "test",
    workspaceExternalId: id,
    workspaceName: "Workspace",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const human: KnowledgeContext = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    actor: {
      kind: "human",
      principalKind: "human_session",
      subjectId,
      writeScopes: ["workspace", "personal"],
      settingsScopes: ["workspace", "personal"],
      review: true,
    },
  };
  await saveAgentLearningSettings(client.db, human, {
    scope: "workspace",
    operationId: crypto.randomUUID(),
    expectedVersion: 0,
    settings: { knowledge: mode, instructions: "review_first", skills: "review_first" },
  });
  const session = await withSessionRlsActorContext({ subjectId }, () =>
    createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "What are Acme's renewal terms?",
      resources: [],
      metadata: {},
      model: "codex/gpt-5.6-sol",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId },
      createdByContext: {},
    }),
  );
  await initializeSessionStartAtomically(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error("Could not claim source task");
  const authorization = async (
    tools: FirstPartyMcpToolName[] = ["knowledge_retain_file"],
    fileRead = true,
  ) =>
    `Bearer ${await signDelegatedAccessToken(SECRET, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      subjectId: "worker:test",
      principalKind: "agent_attempt",
      permissions: fileRead ? ["files:read", "documents:search"] : ["documents:search"],
      firstPartyMcpTools: tools,
      sessionId: session.id,
      turnId: claim.turn.id,
      attemptId,
      executionGeneration: claim.turn.executionGeneration,
      exp: Math.floor(Date.now() / 1000) + 3600,
    })}`;
  const fileId = crypto.randomUUID();
  const bytes = new TextEncoder().encode("original PDF bytes");
  const uploaded = await createFileUpload(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    fileId,
    filename: "Acme.pdf",
    safeFilename: "Acme.pdf",
    contentType,
    sizeBytes: bytes.length,
    sha256: null,
    bucket: "test",
    objectKey: fileId,
    expiresAt: new Date(Date.now() + 60_000),
  });
  await completeFileUpload(client.db, grant.workspaceId, uploaded.uploadId);
  const calls: string[] = [];
  let parserFails = false;
  let parserError = "Test extraction unavailable";
  let stored: Uint8Array | null = bytes;
  const app = new Hono();
  const deps = {
    settings: testSettings({ productAccessMode: "managed", delegationSecret: SECRET }),
    db: client.db,
    managedAuth: null,
    objectStorage: {
      getObjectBytes: async (key: string) => {
        calls.push(`read:${key}`);
        return stored ? { bytes: stored } : null;
      },
    },
    getDocumentServices: () => ({
      parser: parser ?? {
        name: "fixture",
        parse: async (input: Uint8Array) => {
          expect(input).toEqual(bytes);
          calls.push("parse");
          if (parserFails) throw new Error(parserError);
          return { text: "  Acme renews in December.\n\u0000Exact extracted text.  " };
        },
      },
    }),
  } as unknown as ApiRouteDeps;
  registerFileRoutes(app, deps);
  registerKnowledgeRoutes(app, deps);
  registerDocumentRoutes(app, deps);
  // Expected parser errors stay HTTP failures; the worker records a retryable receipt.
  app.onError((error, c) => {
    if (error instanceof ApiHttpError && error.retryable) {
      const { code, message, retryable, details } = error;
      return c.json({ error: { code, message, retryable, details } }, error.status);
    }
    return "getResponse" in error
      ? (error as { getResponse: () => Response }).getResponse()
      : c.json({ error: "Source preparation failed" }, 500);
  });
  const url = `http://test/v1/workspaces/${grant.workspaceId}/knowledge/files/${fileId}/prepare`;
  return {
    app,
    deps,
    session,
    human,
    agentGrant: {
      ...grant,
      subjectId: "worker:test",
      principalKind: "agent_attempt" as const,
      metadata: {
        sessionId: session.id,
        turnId: claim.turn.id,
        attemptId,
        executionGeneration: claim.turn.executionGeneration,
      },
    },
    grant,
    fileId,
    subjectId,
    url,
    calls,
    authorization,
    failParser: (value: boolean, message = parserError) => {
      parserFails = value;
      parserError = message;
    },
    store: (value: Uint8Array | null) => {
      stored = value;
    },
  };
}

describe("chat file to retained source through the public API", () => {
  test("uses the existing original, exact parser text and one pending source for repeated requests", async () => {
    const f = await fixture("review_first");
    const headers = { authorization: await f.authorization() };
    const response = await f.app.request(f.url, { method: "POST", headers });
    expect(response.status).toBe(200);
    const saved = (await response.json()) as KnowledgeFilePreparationResult;
    expect(saved.status === "retained" && saved.receipt.outcome).toBe("pending");
    const retry = await f.app.request(f.url, { method: "POST", headers });
    const replayed = (await retry.json()) as KnowledgeFilePreparationResult;
    expect(replayed.status === "retained" && replayed.receipt.replayed).toBe(true);
    expect(f.calls.filter((call) => call === "parse")).toHaveLength(1);
  });
  test("Off, a missing file permission or a narrowed tool selection never touches the object store", async () => {
    const off = await fixture("off");
    const disabled = await off.app.request(off.url, {
      method: "POST",
      headers: { authorization: await off.authorization() },
    });
    expect(disabled.status).toBe(200);
    expect((await disabled.json()).status).toBe("disabled");
    expect(off.calls).toEqual([]);
    const f = await fixture();
    for (const authorization of [
      await f.authorization([]),
      await f.authorization(["knowledge_retain_file"], false),
    ]) {
      expect(
        (await f.app.request(f.url, { method: "POST", headers: { authorization } })).status,
      ).toBe(403);
    }
    expect(f.calls).toEqual([]);
  });
  test("retired Memory routes cannot write to a second store", async () => {
    const f = await fixture();
    const url = f.url.replace(/\/knowledge\/files\/[^/]+\/prepare$/, "/knowledge/memories");
    const response = await f.app.request(url, {
      method: "POST",
      headers: { authorization: await f.authorization(), "content-type": "application/json" },
      body: JSON.stringify({ text: "An old client tries to write", kind: "decision" }),
    });
    expect(response.status).toBe(410);
    expect((await response.json()).error.code).toBe("memory_replaced");
    expect(f.calls).toEqual([]);
  });

  test("a failed extraction can retry the same original and does not create a false ready source", async () => {
    const f = await fixture();
    f.failParser(true);
    const headers = { authorization: await f.authorization() };
    expect((await f.app.request(f.url, { method: "POST", headers })).status).toBe(500);
    f.failParser(false);
    const response = await f.app.request(f.url, { method: "POST", headers });
    expect(response.status).toBe(200);
    const saved = (await response.json()) as KnowledgeFilePreparationResult;
    expect(saved.status === "retained" && saved.receipt.outcome).toBe("published");
    expect(f.calls.filter((call) => call === "parse")).toHaveLength(2);
  });
});

test("a file that can't be read says why instead of asking for a retry", async () => {
  const f = await fixture();
  const server = new McpServer({ name: "unreadable-file-test", version: "1" });
  registerKnowledgeEntryTools(server, f.deps, f.agentGrant, f.session.id);
  const mcp = new McpClient({ name: "agent", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await mcp.connect(left);
  const headers = { authorization: await f.authorization() };
  const expectRefusal = async (code: string) => {
    const response = await f.app.request(f.url, { method: "POST", headers });
    expect(response.status).toBe(422);
    const refused = (await response.text()).trim();
    const result = await mcp.callTool({
      name: "knowledge_retain_file",
      arguments: { fileId: f.fileId },
    });
    expect(result.isError).toBe(true);
    const { error } = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    expect(error.code).toBe(code);
    expect(error.message).not.toMatch(/retry|temporarily/u);
    expect(refused).toBe(error.message);
  };
  try {
    for (const [message, code] of [
      ["Parsed document is empty: Acme.pdf", "knowledge_file_no_text"],
      ["PDF error: password required", "knowledge_file_password"],
      ["PDF error: invalid PDF format", "knowledge_file_unreadable"],
      ["image error: Format error decoding Png", "knowledge_file_unreadable"],
      ["conversion error: LibreOffice is not installed.", "knowledge_file_unreadable"],
      [new DocumentTooLargeToReadError().message, "knowledge_file_too_large"],
    ] as const) {
      f.failParser(true, message);
      await expectRefusal(code);
    }
    f.store(new TextEncoder().encode("other bytes"));
    await expectRefusal("knowledge_file_changed");
  } finally {
    await mcp.close();
    await server.close();
  }
}, 60_000);

/** The knowledge tool an agent would call for this file. */
async function retainFileTool(f: Awaited<ReturnType<typeof fixture>>) {
  const server = new McpServer({ name: "busy-reader-test", version: "1" });
  registerKnowledgeEntryTools(server, f.deps, f.agentGrant, f.session.id);
  const mcp = new McpClient({ name: "agent", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await mcp.connect(left);
  return {
    call: async () => {
      const result = await mcp.callTool({
        name: "knowledge_retain_file",
        arguments: { fileId: f.fileId },
      });
      return {
        isError: result.isError,
        ...JSON.parse((result.content as Array<{ text: string }>)[0]!.text),
      };
    },
    close: async () => {
      await mcp.close();
      await server.close();
    },
  };
}

test("an API reads one file at a time and tells the next one to try again", async () => {
  const parser = new LiteParseDocumentParser(apiDocumentParserOptions());
  const f = await fixture("automatic", "application/pdf", parser);
  const other = { workspaceId: "other", filename: "a.xlsx", contentType: "application/x" };
  const gate = Promise.withResolvers<void>();
  const reading = parser.turn(other as never, {}, () => gate.promise);
  const tool = await retainFileTool(f);
  const headers = { authorization: await f.authorization() };
  const message = "Other files are being read right now. Try again in a moment.";
  try {
    const response = await f.app.request(f.url, { method: "POST", headers });
    expect(response.status).toBe(503);
    expect((await response.json()).error).toMatchObject({
      message,
      retryable: true,
      details: { code: "knowledge_file_busy" },
    });
    expect(await tool.call()).toMatchObject({
      isError: true,
      error: { code: "knowledge_file_busy", message },
    });
    // Refused before the file was even downloaded.
    expect(f.calls).toEqual([]);
    gate.resolve();
    await reading;
    expect((await f.app.request(f.url, { method: "POST", headers })).status).toBe(200);
  } finally {
    gate.resolve();
    await tool.close();
  }
}, 60_000);

/** An API without the parser, its storage, and the worker that reads for it. */
async function workerReads(
  f: Awaited<ReturnType<typeof fixture>>,
  parse: DocumentParser["parse"] = async () => ({ text: "Acme renews in December." }) as never,
  place = "original",
) {
  const folder = `workspaces/${f.grant.workspaceId}/files/${f.fileId}/`;
  const original = `${folder}${place}/Acme.pdf`;
  await shared.admin`UPDATE files SET object_key=${original} WHERE id=${f.fileId}`;
  const objects = new Map<string, { bytes: Uint8Array; version: number }>();
  let version = 0;
  const put = (key: string, bytes: Uint8Array) =>
    void objects.set(key, { bytes, version: ++version });
  put(original, new TextEncoder().encode("original PDF bytes"));
  const storage = {
    bucket: "test",
    getObjectBytes: async (key: string) => {
      const object = objects.get(key);
      return object ? { bytes: object.bytes, contentType: "application/octet-stream" } : null;
    },
    headObject: async (key: string) => {
      const object = objects.get(key);
      return object ? { VersionToken: String(object.version) } : null;
    },
    putObject: async ({ key, body }: { key: string; body: Uint8Array }) => put(key, body),
    putObjectIfAbsent: async ({ key, body }: { key: string; body: Uint8Array }) => {
      if (objects.has(key)) return false;
      put(key, body);
      return true;
    },
    deleteObject: async (key: string) => void objects.delete(key),
  } as unknown as ObjectStorage;
  const starts: KnowledgeFileReadInput[] = [];
  const deletions: { objectKeys: string[]; deleteAfter: Date }[] = [];
  const parses = { count: 0 };
  const parser: DocumentParser = {
    name: "worker",
    parse: async (...args) => {
      parses.count += 1;
      return await parse(...args);
    },
  };
  const read = (input: KnowledgeFileReadInput, attempt = 1) =>
    runKnowledgeFileRead(storage, parser, input, { attempt });
  const state = { workerRuns: true, startFails: false, asked: 0 };
  const deps: KnowledgeFileDeps = {
    db: client.db,
    objectStorage: storage,
    getDocumentServices: () => ({
      parser: {
        name: "none",
        readsHere: () => false,
        parse: async () => {
          throw new Error("The API must not parse");
        },
      },
    }),
    workflowClient: {
      scheduleTransientObjectDeletion: async (input: {
        objectKeys: string[];
        deleteAfter: Date;
      }) => {
        // The deletion is certain before anything of this read is written.
        const [readId] = /[^/]+(?=\.json$)/u.exec(
          input.objectKeys.find((key) => !key.endsWith("/read.json"))!,
        )!;
        for (const [key, { bytes }] of objects)
          expect(key + new TextDecoder().decode(bytes)).not.toContain(readId);
        deletions.push(input);
      },
      startKnowledgeFileRead: async (input: KnowledgeFileReadInput) => {
        if (state.startFails) throw new Error("engine unavailable");
        state.asked += 1;
        if (starts.some((start) => start.readId === input.readId)) return;
        starts.push(input);
        if (state.workerRuns) void read(input);
      },
    },
  } as unknown as KnowledgeFileDeps;
  Object.assign(f.deps, deps);
  const { accountId, workspaceId, metadata } = f.agentGrant;
  const context: KnowledgeContext = {
    accountId,
    workspaceId,
    actor: { kind: "agent", ...metadata },
  };
  const left = () => [...objects.keys()].filter((key) => key !== original);
  return {
    objects,
    storage,
    original,
    put,
    starts,
    deletions,
    parses,
    state,
    read,
    left,
    /** One request that waits only briefly. */
    ask: (waitMs = 5_000) => prepareKnowledgeFile(deps, context, f.fileId, "evidence", { waitMs }),
    sources: async () =>
      Number(
        (
          await shared.admin`SELECT count(*)::int AS count FROM knowledge_entries WHERE account_id=${f.grant.accountId}`
        )[0]!.count,
      ),
    age: (minutes: number) => {
      const key = left().find((name) => name.endsWith("/read.json"))!;
      const note = JSON.parse(new TextDecoder().decode(objects.get(key)!.bytes));
      note.startedAt -= minutes * 60_000;
      put(key, new TextEncoder().encode(JSON.stringify(note)));
    },
  };
}

describe("an API without the parser has the worker read the file", () => {
  test("saves the worker's text with the caller's rights and leaves nothing behind", async () => {
    const f = await fixture("review_first");
    const w = await workerReads(f);
    const headers = { authorization: await f.authorization() };
    const response = await f.app.request(f.url, { method: "POST", headers });
    expect(response.status).toBe(200);
    const saved = (await response.json()) as KnowledgeFilePreparationResult;
    expect(saved.status === "retained" && saved.receipt.outcome).toBe("pending");
    expect(w.left()).toEqual([]);
    expect(w.deletions).toHaveLength(1);
    expect(w.deletions[0]!.objectKeys).toHaveLength(2);
    // Later than the last moment the read could still write its text.
    expect(w.deletions[0]!.deleteAfter.getTime()).toBeGreaterThan(
      Date.now() + KNOWLEDGE_FILE_READ_MS + 10 * 60_000,
    );
    expect((await f.app.request(f.url, { method: "POST", headers })).status).toBe(200);
    expect(w.parses.count).toBe(1);
    expect(await w.sources()).toBe(1);
  });

  test("says the file is still being read, saves nothing, and saves once when asked again", async () => {
    const f = await fixture();
    const gate = Promise.withResolvers<void>();
    const w = await workerReads(f, async () => {
      await gate.promise;
      return { text: "Acme renews in December." } as never;
    });
    await expect(w.ask(50)).rejects.toMatchObject({ code: "knowledge_file_reading" });
    await expect(w.ask(50)).rejects.toMatchObject({ code: "knowledge_file_reading" });
    expect(await w.sources()).toBe(0);
    gate.resolve();
    // Whoever saves first, the others get the same entry and never a refusal.
    for (const result of await Promise.all([w.ask(), w.ask(), w.ask(), w.ask()]))
      expect(result).toMatchObject({ status: "retained" });
    expect(await w.ask()).toMatchObject({ status: "retained" });
    expect(w.starts).toHaveLength(1);
    expect(w.parses.count).toBe(1);
    expect(await w.sources()).toBe(1);
    expect(w.left()).toEqual([]);
  });

  test("a request that finds the file saved meanwhile starts no second read", async () => {
    const f = await fixture();
    const w = await workerReads(f);
    const create = w.storage.putObjectIfAbsent!;
    const held = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    w.storage.putObjectIfAbsent = async (object) => {
      w.storage.putObjectIfAbsent = create;
      reached.resolve();
      await held.promise;
      return await create(object);
    };
    const late = w.ask();
    await reached.promise;
    expect(await w.ask()).toMatchObject({ status: "retained" });
    held.resolve();
    expect(await late).toMatchObject({ status: "retained" });
    expect(w.starts).toHaveLength(1);
    expect(w.parses.count).toBe(1);
    expect(await w.sources()).toBe(1);
    expect(w.left()).toEqual([]);
  });

  test("checks access on every call, also while the file is being read", async () => {
    const f = await fixture();
    const w = await workerReads(f);
    w.state.workerRuns = false;
    await expect(w.ask(0)).rejects.toMatchObject({ code: "knowledge_file_reading" });
    await w.read(w.starts[0]!);
    const denied = await f.app.request(f.url, {
      method: "POST",
      headers: { authorization: await f.authorization(["knowledge_retain_file"], false) },
    });
    expect(denied.status).toBe(403);
    await shared.admin`UPDATE files SET status='deleted' WHERE id=${f.fileId}`;
    await expect(w.ask(0)).rejects.not.toMatchObject({ code: "knowledge_file_reading" });
    expect(await w.sources()).toBe(0);
  });

  test("a file it can't read is refused with the reason, through the API and the tool", async () => {
    const f = await fixture();
    const w = await workerReads(f, async () => {
      throw new Error("PDF error: password required");
    });
    const headers = { authorization: await f.authorization() };
    const response = await f.app.request(f.url, { method: "POST", headers });
    expect(response.status).toBe(422);
    const tool = await retainFileTool(f);
    try {
      expect(await tool.call()).toMatchObject({
        isError: true,
        error: { code: "knowledge_file_password" },
      });
    } finally {
      await tool.close();
    }
    // The answer is kept a while, so the same file isn't read over and over.
    expect(w.parses.count).toBe(1);
    expect(await w.sources()).toBe(0);
  });

  test("a read that never ends is a clear failure, and the next call starts a new one", async () => {
    const f = await fixture();
    const w = await workerReads(f);
    w.state.workerRuns = false;
    await expect(w.ask(0)).rejects.toMatchObject({ code: "knowledge_file_reading" });
    const lost = w.starts[0]!;
    w.age(46);
    // Too late for the worker: its text could outlive the scheduled deletion.
    await w.read(lost);
    expect(w.parses.count).toBe(0);
    w.age(5);
    await expect(w.ask(0)).rejects.toMatchObject({ code: "knowledge_file_timeout" });
    expect(w.left()).toEqual([]);
    w.state.workerRuns = true;
    expect(await w.ask()).toMatchObject({ status: "retained" });
    expect(w.starts).toHaveLength(2);
    // The read that was given up leaves nothing when it wakes up after all.
    await w.read(lost);
    expect(w.left()).toEqual([]);
  });

  test("a start that fails can be asked for again", async () => {
    const f = await fixture();
    const w = await workerReads(f);
    w.state.startFails = true;
    await expect(w.ask()).rejects.toMatchObject({ code: "knowledge_file_interrupted" });
    expect(w.left()).toEqual([]);
    w.state.startFails = false;
    expect(await w.ask()).toMatchObject({ status: "retained" });
  });

  test("text of an original that was replaced is not used", async () => {
    const f = await fixture();
    const w = await workerReads(f);
    w.state.workerRuns = false;
    await expect(w.ask(0)).rejects.toMatchObject({ code: "knowledge_file_reading" });
    await w.read(w.starts[0]!);
    w.put(w.original, new TextEncoder().encode("another PDF bytes!"));
    w.state.workerRuns = true;
    await w.ask();
    expect(w.starts).toHaveLength(2);
    expect(w.parses.count).toBe(2);
  });

  test("a lost worker is tried again, and the last attempt only reports", async () => {
    const f = await fixture();
    let fails = true;
    const w = await workerReads(f, async () => {
      if (fails) throw new Error("Reading this file stopped unexpectedly. Try again.");
      return { text: "Acme renews in December." } as never;
    });
    w.state.workerRuns = false;
    await expect(w.ask(0)).rejects.toMatchObject({ code: "knowledge_file_reading" });
    const [input] = w.starts;
    const waiting = w.ask().catch((error: { code: string }) => error.code);
    while (w.state.asked < 2) await Bun.sleep(1);
    for (let attempt = 1; attempt <= KNOWLEDGE_FILE_READ_ATTEMPTS; attempt++)
      await expect(w.read(input!, attempt)).rejects.toThrow("stopped unexpectedly");
    await w.read(input!, KNOWLEDGE_FILE_READ_ATTEMPTS + 1);
    expect(w.parses.count).toBe(KNOWLEDGE_FILE_READ_ATTEMPTS);
    expect(await waiting).toBe("knowledge_file_interrupted");
    expect(w.left()).toEqual([]);
    // Nobody waits for the next one's answer, so asking again just starts another.
    await expect(w.ask(0)).rejects.toMatchObject({ code: "knowledge_file_reading" });
    await w.read(w.starts[1]!, KNOWLEDGE_FILE_READ_ATTEMPTS + 1);
    fails = false;
    w.state.workerRuns = true;
    expect(await w.ask()).toMatchObject({ status: "retained" });
    expect(w.starts).toHaveLength(3);
    expect(WORKFLOW_ACTIVITY_OPTIONS.readKnowledgeFile.retry.maximumAttempts).toBe(
      KNOWLEDGE_FILE_READ_ATTEMPTS + 1,
    );
  });

  test("two requests that find the same unclaimed answer share the next read", async () => {
    const f = await fixture();
    const w = await workerReads(f);
    w.state.workerRuns = false;
    await expect(w.ask(0)).rejects.toMatchObject({ code: "knowledge_file_reading" });
    await w.read(w.starts[0]!, KNOWLEDGE_FILE_READ_ATTEMPTS + 1);
    const load = w.storage.getObjectBytes;
    const held = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    // The late request has the old answer in hand while the other one replaces it.
    w.storage.getObjectBytes = async (key) => {
      const object = await load(key);
      if (key.endsWith(`${w.starts[0]!.readId}.json`)) {
        w.storage.getObjectBytes = load;
        reached.resolve();
        await held.promise;
      }
      return object;
    };
    const late = w.ask();
    await reached.promise;
    await expect(w.ask(0)).rejects.toMatchObject({ code: "knowledge_file_reading" });
    held.resolve();
    while (w.state.asked < 3) await Bun.sleep(1);
    await w.read(w.starts[1]!);
    expect(await late).toMatchObject({ status: "retained" });
    expect(w.starts).toHaveLength(2);
    expect(w.left()).toEqual([]);
  });

  for (const step of ["getObjectBytes", "deleteObject"] as const)
    test(`an unclaimed answer survives a failed ${step}, and the next request saves the file`, async () => {
      const f = await fixture();
      const w = await workerReads(f);
      w.state.workerRuns = false;
      await expect(w.ask(0)).rejects.toMatchObject({ code: "knowledge_file_reading" });
      await w.read(w.starts[0]!, KNOWLEDGE_FILE_READ_ATTEMPTS + 1);
      w.state.workerRuns = true;
      const { getObjectBytes: load, deleteObject: remove } = w.storage;
      let answered = false;
      let failed = false;
      const failOnce = (at: typeof step, key: string) => {
        if (at !== step || failed || !answered || !key.endsWith("/read.json")) return;
        failed = true;
        throw new Error("storage is unavailable");
      };
      w.storage.getObjectBytes = async (key) => {
        failOnce("getObjectBytes", key);
        const object = await load(key);
        if (key.endsWith(`${w.starts[0]!.readId}.json`)) answered = true;
        return object;
      };
      w.storage.deleteObject = async (key) => {
        failOnce("deleteObject", key);
        await remove(key);
      };
      await expect(w.ask()).rejects.toMatchObject({ code: "knowledge_file_interrupted" });
      expect(failed).toBe(true);
      expect(await w.ask()).toMatchObject({ status: "retained" });
      expect(w.starts).toHaveLength(2);
      expect(w.left()).toEqual([]);
    });

  test("an original replaced while it is read is not saved", async () => {
    const f = await fixture();
    const w = await workerReads(f, async () => {
      w.put(w.original, new TextEncoder().encode("another PDF bytes!"));
      return { text: "Acme renews in December." } as never;
    });
    await expect(w.ask()).rejects.toMatchObject({ code: "knowledge_file_interrupted" });
    expect(await w.sources()).toBe(0);
    expect(w.left()).toEqual([]);
  });

  test("a file deleted while it is read ends the wait and leaves no text", async () => {
    const f = await fixture();
    const gate = Promise.withResolvers<void>();
    const w = await workerReads(f, async () => {
      await gate.promise;
      return { text: "Acme renews in December." } as never;
    });
    w.state.workerRuns = false;
    const waiting = w.ask().catch((error: { code: string }) => error.code);
    while (w.starts.length === 0) await Bun.sleep(1);
    const reading = w.read(w.starts[0]!);
    while (w.parses.count === 0) await Bun.sleep(1);
    await deleteKnowledgeFileText(w.storage, w.original);
    expect(await waiting).toBe("knowledge_file_interrupted");
    gate.resolve();
    await reading;
    expect(w.left()).toEqual([]);
  });

  test("a worker with another version of the parser leaves the read to others", async () => {
    const f = await fixture();
    const w = await workerReads(f);
    w.state.workerRuns = false;
    await expect(w.ask(0)).rejects.toMatchObject({ code: "knowledge_file_reading" });
    const input = w.starts[0]!;
    // What an API with another version leaves, seen by this worker.
    const other = { ...input, parserVersion: "liteparse-other" };
    for (const key of w.left())
      w.put(key.replace(input.parserVersion, other.parserVersion), w.objects.get(key)!.bytes);
    await expect(w.read(other)).rejects.toThrow("another version of the parser");
    await w.read(other, KNOWLEDGE_FILE_READ_ATTEMPTS + 1);
    const answer = w
      .left()
      .find((key) => key.endsWith(`${other.parserVersion}/${input.readId}.json`));
    expect(JSON.parse(new TextDecoder().decode(w.objects.get(answer!)!.bytes))).toEqual({
      code: "knowledge_file_interrupted",
    });
    expect(w.parses.count).toBe(0);
    const { dependencies } = JSON.parse(
      readFileSync(new URL("../../../packages/documents/package.json", import.meta.url), "utf8"),
    );
    expect(KNOWLEDGE_FILE_PARSER_VERSION).toBe(
      `liteparse-${dependencies["@llamaindex/liteparse"]}-2`,
    );
  });

  test("a worker takes on a few reads and asks for the others to be tried again", async () => {
    const gate = Promise.withResolvers<void>();
    const waits = [];
    const files = [];
    for (let i = 0; i < 7; i++) {
      const w = await workerReads(await fixture(), async () => {
        await gate.promise;
        return { text: "Acme renews in December." } as never;
      });
      files.push(w);
      waits.push(await w.ask(20).catch((error: { code: string }) => error.code));
    }
    expect(waits.slice(0, 6)).toEqual(Array(6).fill("knowledge_file_reading"));
    expect(waits[6]).toBe("knowledge_file_busy");
    gate.resolve();
    for (const w of files) expect(await w.ask()).toMatchObject({ status: "retained" });
  });

  test("a busy workspace leaves the worker's other places to other workspaces", async () => {
    const gate = Promise.withResolvers<void>();
    const parse = async () => {
      await gate.promise;
      return { text: "Acme renews in December." } as never;
    };
    const busy = await workerReads(await fixture(), parse);
    await expect(busy.ask(20)).rejects.toMatchObject({ code: "knowledge_file_reading" });
    const first = busy.starts[0]!;
    const noteKey = busy.left().find((key) => key.endsWith("/read.json"))!;
    const note = JSON.parse(new TextDecoder().decode(busy.objects.get(noteKey)!.bytes));
    // Three more files of the same workspace.
    const more = [1, 2, 3].map(() => {
      const input = { ...first, fileId: crypto.randomUUID(), readId: crypto.randomUUID() };
      const move = (key: string) => key.replace(first.fileId, input.fileId);
      const file = { ...note.file, id: input.fileId, objectKey: move(busy.original) };
      busy.put(file.objectKey, busy.objects.get(busy.original)!.bytes);
      const copy = JSON.stringify({ ...note, readId: input.readId, file });
      busy.put(move(noteKey), new TextEncoder().encode(copy));
      const result = () => {
        const object = busy.objects.get(move(noteKey).replace("read.json", `${input.readId}.json`));
        return object && JSON.parse(new TextDecoder().decode(object.bytes));
      };
      return { done: busy.read(input), result };
    });
    await Promise.all([more[1]!.done, more[2]!.done]);
    expect(more.map(({ result }) => result())).toEqual([
      undefined,
      { code: "knowledge_file_busy" },
      { code: "knowledge_file_busy" },
    ]);
    const other = await workerReads(await fixture(), parse);
    await expect(other.ask(20)).rejects.toMatchObject({ code: "knowledge_file_reading" });
    gate.resolve();
    await more[0]!.done;
    expect(more[0]!.result()).toMatchObject({ text: "Acme renews in December." });
    expect(await other.ask()).toMatchObject({ status: "retained" });
    expect(await busy.ask()).toMatchObject({ status: "retained" });
  });

  test("a file stored in another workspace is never read there", async () => {
    const f = await fixture();
    const w = await workerReads(f);
    const key = `workspaces/${crypto.randomUUID()}/files/${f.fileId}/original/Acme.pdf`;
    await shared.admin`UPDATE files SET object_key=${key} WHERE id=${f.fileId}`;
    await expect(w.ask()).rejects.toMatchObject({ code: "knowledge_file_not_read_here" });
    expect(w.starts).toEqual([]);
    expect(w.left()).toEqual([]);
  });

  for (const place of ["original", "sandbox", "tool-results"])
    test(`deleting a file under ${place}/ deletes its text, and a later read leaves none`, async () => {
      const f = await fixture();
      const w = await workerReads(f, undefined, place);
      w.state.workerRuns = false;
      await expect(w.ask(0)).rejects.toMatchObject({ code: "knowledge_file_reading" });
      await w.read(w.starts[0]!);
      expect(w.left()).toHaveLength(2);
      // A repeated attempt keeps the answer that is there.
      await w.read(w.starts[0]!);
      expect(w.parses.count).toBe(1);
      await deleteKnowledgeFileText(w.storage, w.original);
      expect(w.left()).toEqual([]);
      await w.read(w.starts[0]!);
      expect(w.left()).toEqual([]);
    });
});

/** The process this one started to read a file. */
function readerProcess(): number | undefined {
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/u.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const command = readFileSync(`/proc/${entry}/cmdline`, "utf8");
      if (parent === process.pid && command.includes("opengeni-isolated-")) return Number(entry);
    } catch {
      // It ended while being looked at.
    }
  }
  return undefined;
}

test.skipIf(process.platform !== "linux")(
  "an API whose file reader is killed keeps serving, and the file can be read again",
  async () => {
    const parser = new LiteParseDocumentParser(apiDocumentParserOptions());
    const f = await fixture("automatic", "application/pdf", parser);
    const headers = { authorization: await f.authorization() };
    const reading = f.app.request(f.url, { method: "POST", headers });
    const deadline = Date.now() + 10_000;
    let reader: number | undefined;
    while (!(reader = readerProcess()) && Date.now() < deadline) await Bun.sleep(1);
    process.kill(reader!, "SIGKILL");
    const response = await reading;
    expect(response.status).toBe(503);
    expect((await response.json()).error).toMatchObject({
      message: "Reading this file stopped unexpectedly. Try again.",
      retryable: true,
      details: { code: "knowledge_file_interrupted" },
    });
    const files = `http://test/v1/workspaces/${f.grant.workspaceId}/files`;
    expect((await f.app.request(files, { headers })).status).toBe(200);
    expect((await f.app.request(f.url, { method: "POST", headers })).status).toBe(200);
  },
  60_000,
);

test("a file's memory leaves room for the API itself", () => {
  const gib = 1024 ** 3;
  expect(documentReadingBytes(2 * gib, 16 * gib)).toBe(gib);
  expect(documentReadingBytes(gib, 16 * gib)).toBe(gib / 2);
  // No limit: a value beyond the machine's own memory, or zero.
  expect(documentReadingBytes(2 ** 60, 8 * gib)).toBe(7 * gib);
  expect(documentReadingBytes(0, 8 * gib)).toBe(7 * gib);
});

test("the public file catalogue excludes private originals before paging and validates cursors", async () => {
  const f = await fixture();
  const privateId = crypto.randomUUID();
  const privateUpload = await withSessionRlsActorContext(
    { subjectId: f.subjectId, privateFileOwnerSubjectId: f.subjectId },
    () =>
      createFileUpload(client.db, {
        accountId: f.grant.accountId,
        workspaceId: f.grant.workspaceId,
        fileId: privateId,
        filename: "Private.pdf",
        safeFilename: "Private.pdf",
        contentType: "application/pdf",
        sizeBytes: 4,
        sha256: null,
        bucket: "test",
        objectKey: privateId,
        expiresAt: new Date(Date.now() + 60000),
        privateOwnerSubjectId: f.subjectId,
      }),
  );
  await withSessionRlsActorContext(
    { subjectId: f.subjectId, privateFileOwnerSubjectId: f.subjectId },
    () => completeFileUpload(client.db, f.grant.workspaceId, privateUpload.uploadId),
  );
  // A service using the same human-shaped subject is not a personal-file owner.
  const authorization = `Bearer ${await signDelegatedAccessToken(SECRET, {
    accountId: f.grant.accountId,
    workspaceId: f.grant.workspaceId,
    subjectId: f.subjectId,
    principalKind: "service",
    permissions: ["files:read"],
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}`;
  const url = `http://test/v1/workspaces/${f.grant.workspaceId}/files`;
  const page = await f.app.request(`${url}?limit=1`, { headers: { authorization } });
  expect(page.status).toBe(200);
  expect(page.headers.get("cache-control")).toBe("private, no-store");
  expect(await page.json()).toMatchObject({ files: [{ id: f.fileId }], nextCursor: null });
  const personal = await f.app.request(`${url}?scope=personal`, { headers: { authorization } });
  expect(await personal.json()).toEqual({ files: [], nextCursor: null });
  const malformed = await f.app.request(`${url}?cursor=not-a-cursor`, {
    headers: { authorization },
  });
  expect(malformed.status).toBe(422);
  const denied = await f.app.request(url, {
    headers: { authorization: await f.authorization([], false) },
  });
  expect(denied.status).toBe(403);
});

test("first-party MCP explicitly discovers and corrects a pending finding without publishing it", async () => {
  const f = await fixture("review_first");
  const server = new McpServer({ name: "knowledge-test", version: "1" });
  registerKnowledgeEntryTools(server, f.deps, f.agentGrant, f.session.id);
  const mcp = new McpClient({ name: "agent", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await mcp.connect(left);
  async function call(name: string, args: Record<string, unknown>) {
    const result = await mcp.callTool({ name, arguments: args });
    expect(result.isError).not.toBe(true);
    return JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
  }
  try {
    const groupId = crypto.randomUUID(),
      entryId = crypto.randomUUID();
    await call("knowledge_save", {
      operationId: crypto.randomUUID(),
      entryId: groupId,
      expectedVersion: 0,
      entry: { kind: "group", title: "Acme", content: "Customer" },
    });
    await call("knowledge_save", {
      operationId: crypto.randomUUID(),
      entryId,
      expectedVersion: 0,
      entry: {
        kind: "fact",
        title: "Acme renewal",
        content: "Likely December",
        groupIds: [groupId],
      },
    });
    expect((await call("knowledge_get", { entryId })).found).toBe(false);
    expect((await call("knowledge_search", { query: "renewal", mode: "keyword" })).entries).toEqual(
      [],
    );
    const search = await call("knowledge_search", {
      query: "renewal",
      mode: "keyword",
      view: "needs_review",
    });
    expect(search.entries.map((entry: { id: string }) => entry.id)).toEqual([entryId]);
    expect((await call("knowledge_browse", { view: "needs_review" })).entries[0].id).toBe(groupId);
    expect((await call("knowledge_browse", { groupId, view: "needs_review" })).entries[0].id).toBe(
      entryId,
    );
    const pending = await call("knowledge_get", { entryId, view: "needs_review" });
    expect(pending.revision.outcome).toBe("pending");
    const saved = await call("knowledge_save", {
      operationId: crypto.randomUUID(),
      entryId,
      expectedVersion: pending.version,
      entry: { ...pending.revision.entry, content: "December, date unconfirmed" },
    });
    expect(saved.outcome).toBe("pending");
    expect((await call("knowledge_get", { entryId })).found).toBe(false);
    expect(
      (await call("knowledge_search", { query: "renewal", mode: "keyword", view: "needs_review" }))
        .entries,
    ).toHaveLength(1);
  } finally {
    await mcp.close();
    await server.close();
  }
});

test("message retention pins the real conversation message and respects review-first", async () => {
  const f = await fixture("review_first");
  const server = new McpServer({ name: "message-evidence-test", version: "1" });
  registerKnowledgeEntryTools(server, f.deps, f.agentGrant, f.session.id);
  const mcp = new McpClient({ name: "agent", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await mcp.connect(left);
  const call = async (name: string, args = {}) => {
    const result = await mcp.callTool({ name, arguments: args });
    if (result.isError) throw new Error(JSON.stringify(result));
    return JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
  };
  try {
    const retained = await call("knowledge_retain_message");
    expect(retained).toMatchObject({ retained: true, outcome: "pending" });
    const record = await call("knowledge_get", { entryId: retained.entryId, view: "needs_review" });
    expect(record.revision.entry.content).toBe("What are Acme's renewal terms?");
    expect(record.revision.entry.source).toMatchObject({
      kind: "conversation",
      sessionId: f.session.id,
      externalId: retained.messageId,
    });
    expect(await call("knowledge_retain_message")).toMatchObject({
      entryId: retained.entryId,
      revisionId: retained.revisionId,
      reused: true,
    });
    expect(await call("knowledge_get", { entryId: retained.entryId })).toEqual({ found: false });
    const foreign = await fixture();
    const [foreignEvent] =
      await shared.admin`SELECT id FROM session_events WHERE session_id=${foreign.session.id} AND type='user.message' ORDER BY sequence LIMIT 1`;
    expect(await call("knowledge_retain_message", { messageId: foreignEvent.id })).toMatchObject({
      retained: false,
    });
    await archiveKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: retained.entryId,
      expectedVersion: retained.version,
    });
    expect(await call("knowledge_retain_message")).toMatchObject({
      retained: false,
      entryId: retained.entryId,
    });
  } finally {
    await mcp.close();
    await server.close();
  }
});

test("prepare-save returns all collection descriptions and pending matches without authoring", async () => {
  const f = await fixture("review_first");
  const { saveKnowledgeEntry } = await import("@opengeni/db");
  const parentId = crypto.randomUUID();
  await saveKnowledgeEntry(client.db, f.human, {
    operationId: crypto.randomUUID(),
    entryId: parentId,
    expectedVersion: 0,
    scope: "workspace",
    entry: { kind: "group", title: "Engineering", content: "Product and implementation decisions" },
  });
  for (let i = 0; i < 26; i++) {
    await saveKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      scope: "workspace",
      entry: {
        kind: "group",
        title: `System ${i}`,
        content: `Technical reference for system ${i}`,
        groupIds: [parentId],
      },
    });
  }
  const server = new McpServer({ name: "save-preparation", version: "1" });
  registerKnowledgeEntryTools(server, f.deps, f.agentGrant, f.session.id);
  const mcp = new McpClient({ name: "agent", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await mcp.connect(left);
  const call = async (name: string, args = {}) => {
    const result = await mcp.callTool({ name, arguments: args });
    if (result.isError) throw new Error(JSON.stringify(result));
    return JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
  };
  try {
    const entryId = crypto.randomUUID();
    await call("knowledge_save", {
      operationId: crypto.randomUUID(),
      entryId,
      expectedVersion: 0,
      entry: {
        kind: "requirement",
        title: "Consistent plugin setup dialogs",
        content: "Plugin setup should reuse the connection dialog components.",
        groupIds: [parentId],
      },
    });
    const [before] =
      await shared.admin`SELECT count(*)::int AS count FROM knowledge_entry_revisions WHERE account_id=${f.grant.accountId}`;
    const prepared = await call("knowledge_prepare_save", { query: "plugin connection dialog" });
    expect(prepared.collections.complete).toBe(true);
    expect(prepared.collections.entries).toHaveLength(27);
    expect(prepared.collections.entries.find((entry: any) => entry.id === parentId)).toMatchObject({
      title: "Engineering",
      description: "Product and implementation decisions",
      parentIds: [],
      view: "published",
    });
    expect(
      prepared.collections.entries.filter((entry: any) => entry.parentIds.includes(parentId)),
    ).toHaveLength(26);
    expect(prepared.matches.needs_review.entries.some((entry: any) => entry.id === entryId)).toBe(
      true,
    );
    expect(prepared.matches.published.entries.some((entry: any) => entry.id === entryId)).toBe(
      false,
    );
    const [after] =
      await shared.admin`SELECT count(*)::int AS count FROM knowledge_entry_revisions WHERE account_id=${f.grant.accountId}`;
    expect(after.count).toBe(before.count);

    const url = `http://test/v1/workspaces/${f.grant.workspaceId}/knowledge/entries/prepare-save`;
    for (const selected of [
      ["knowledge_prepare_save"],
      ["knowledge_search"],
      [],
    ] as FirstPartyMcpToolName[][]) {
      const response = await f.app.request(url, {
        method: "POST",
        headers: {
          authorization: await f.authorization(selected, false),
          "content-type": "application/json",
        },
        body: JSON.stringify({ query: "plugin connection dialog" }),
      });
      expect(response.status).toBe(selected.includes("knowledge_prepare_save") ? 200 : 403);
    }
  } finally {
    await mcp.close();
    await server.close();
  }
}, 180_000);

test("explicit file evidence stays out of discovery while references remain searchable", async () => {
  for (const purpose of ["evidence", "reference"] as const) {
    const f = await fixture();
    const response = await f.app.request(f.url, {
      method: "POST",
      headers: { authorization: await f.authorization(), "content-type": "application/json" },
      body: JSON.stringify({ purpose }),
    });
    expect(response.status).toBe(200);
    const result = (await response.json()) as KnowledgeFilePreparationResult;
    if (result.status !== "retained") throw new Error("Expected source");
    const { getKnowledgeEntry, listKnowledgeEntries } = await import("@opengeni/db");
    const record = await getKnowledgeEntry(client.db, f.human, result.receipt.entryId);
    expect(record?.revision.entry.source?.purpose).toBe(purpose);
    expect(record?.revision.entry.content).toBe(
      "  Acme renews in December.\n\u0000Exact extracted text.  ",
    );
    const found = await listKnowledgeEntries(client.db, f.human, { query: "Acme" });
    expect(found.entries.some((entry) => entry.id === result.receipt.entryId)).toBe(
      purpose === "reference",
    );
    const evidence = await listKnowledgeEntries(client.db, f.human, {
      query: "Acme",
      includeEvidence: true,
    });
    expect(evidence.entries.some((entry) => entry.id === result.receipt.entryId)).toBe(true);
  }
}, 180_000);

test("a selected image retains exact visual evidence without OCR or a searchable text claim", async () => {
  const f = await fixture("automatic", "image/png");
  f.failParser(true);
  const response = await f.app.request(f.url, {
    method: "POST",
    headers: { authorization: await f.authorization() },
  });
  expect(response.status).toBe(200);
  const result = (await response.json()) as KnowledgeFilePreparationResult;
  if (result.status !== "retained") throw new Error("Expected image evidence");
  expect(f.calls).toEqual([`read:${f.fileId}`]);
  const { getKnowledgeEntry } = await import("@opengeni/db");
  const record = await getKnowledgeEntry(client.db, f.human, result.receipt.entryId);
  expect(record?.revision.entry.content).toBe("");
  expect(record?.revision.entry.source).toMatchObject({
    fileId: f.fileId,
    purpose: "evidence",
    retention: "reference",
  });
}, 180_000);
