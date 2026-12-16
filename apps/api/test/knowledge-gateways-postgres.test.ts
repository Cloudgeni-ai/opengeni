import { afterAll, beforeAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AccessGrant } from "@opengeni/contracts";
import {
  knowledgeContextForGateway,
  type AccessGrantAuthorization,
  type ApiRouteDeps,
} from "@opengeni/core";
import {
  createDb,
  createFileUpload,
  saveKnowledgeEntry,
  withSessionRlsActorContext,
  type KnowledgeContext,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { buildFilesMcpServer } from "../src/mcp/files";
import { buildDocumentsMcpServer } from "../src/mcp/documents";

let shared: SharedTestDatabase;
let database: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("knowledge-gateways");
  if (!acquired) throw new Error("Knowledge gateway verification requires PostgreSQL");
  shared = acquired;
  database = createDb(shared.appUrl, { max: 6 });
}, 900_000);
afterAll(async () => {
  await database?.close();
  await shared?.release();
}, 180_000);

async function withClient<T>(server: McpServer, run: (client: Client) => Promise<T>) {
  const client = new Client({ name: "knowledge-gateway-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

test("Files MCP distinguishes a verified owner from delegated subject labels", async () => {
  const accountId = crypto.randomUUID(),
    workspaceId = crypto.randomUUID(),
    fileId = crypto.randomUUID();
  const subjectId = "user:private-files-owner";
  await shared.admin`INSERT INTO managed_accounts(id,name) VALUES(${accountId},'MCP account')`;
  await shared.admin`INSERT INTO workspaces(id,account_id,name) VALUES(${workspaceId},${accountId},'MCP workspace')`;
  await withSessionRlsActorContext({ subjectId, privateFileOwnerSubjectId: subjectId }, () =>
    createFileUpload(database.db, {
      accountId,
      workspaceId,
      fileId,
      privateOwnerSubjectId: subjectId,
      filename: "Private.pdf",
      safeFilename: "Private.pdf",
      contentType: "application/pdf",
      sizeBytes: 123,
      bucket: "test",
      objectKey: fileId,
      expiresAt: new Date(Date.now() + 60_000),
    }),
  );
  await shared.admin`UPDATE files SET status='ready' WHERE id=${fileId}`;
  let signed = 0;
  const deps = {
    db: database.db,
    objectStorage: {
      createGetUrl: async () => {
        signed++;
        return { url: "https://storage.invalid/private", expiresAt: new Date(Date.now() + 60_000) };
      },
    },
  } as ApiRouteDeps;
  const grant: AccessGrant = {
    accountId,
    workspaceId,
    subjectId,
    principalKind: "human_session",
    permissions: ["files:read"],
  };
  const verified: AccessGrantAuthorization = {
    grant,
    accountGrant: null,
    contextIntegrity: true,
    authenticatedSubjectId: subjectId,
    canonicalManagedHumanSession: true,
  };
  const call = (authority: AccessGrant | AccessGrantAuthorization) =>
    withClient(buildFilesMcpServer(deps, authority), (client) =>
      client.callTool({ name: "files_get_download_url", arguments: { fileId } }),
    );
  expect((await call(grant)).isError).toBe(true);
  expect((await call({ ...verified, contextIntegrity: false })).isError).toBe(true);
  expect((await call({ ...verified, authenticatedSubjectId: "user:someone-else" })).isError).toBe(
    true,
  );
  expect(signed).toBe(0);
  const result = await call(verified);
  expect(result.isError).not.toBe(true);
  expect(JSON.stringify(result)).toContain("https://storage.invalid/private");
  expect(signed).toBe(1);
});

test("the delegated docs gateway exposes canonical Knowledge without private or review authority", async () => {
  const accountId = crypto.randomUUID(),
    workspaceId = crypto.randomUUID(),
    subjectId = "user:gateway-owner";
  await shared.admin`INSERT INTO managed_accounts(id,name) VALUES(${accountId},'Knowledge gateway')`;
  await shared.admin`INSERT INTO workspaces(id,account_id,name) VALUES(${workspaceId},${accountId},'Knowledge gateway')`;
  const human: KnowledgeContext = {
    accountId,
    workspaceId,
    actor: {
      kind: "human",
      principalKind: "human_session",
      subjectId,
      writeScopes: ["personal", "workspace"],
      review: true,
      settingsScopes: ["personal", "workspace"],
    },
  };
  const saved = [];
  for (const scope of ["workspace", "personal"] as const)
    saved.push(
      await saveKnowledgeEntry(database.db, human, {
        operationId: crypto.randomUUID(),
        entryId: crypto.randomUUID(),
        expectedVersion: 0,
        scope,
        entry: {
          kind: "fact",
          title: `Acme ${scope}`,
          content: `Acme ${scope} terms. Renewal date: 1 December 2026.`,
        },
      }),
    );
  const grant: AccessGrant = {
    accountId,
    workspaceId,
    subjectId,
    principalKind: "human_session",
    permissions: ["documents:search"],
  };
  const context = await knowledgeContextForGateway({ db: database.db }, grant);
  const server = buildDocumentsMcpServer(database.db, accountId, workspaceId, {} as never, {
    knowledge: context,
  });
  await withClient(server, async (client) => {
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual([
      "knowledge_browse",
      "knowledge_get",
      "knowledge_search",
    ]);
    const found = await client.callTool({
      name: "knowledge_search",
      arguments: { query: "Acme", mode: "keyword" },
    });
    expect(found.isError).not.toBe(true);
    const text = (found.content as Array<{ type: string; text?: string }>).find(
      (item) => item.type === "text",
    )!.text!;
    expect(JSON.parse(text).entries.map((entry: { id: string }) => entry.id)).toEqual([
      saved[0]!.entryId,
    ]);
    const fallback = await client.callTool({
      name: "knowledge_search",
      arguments: { query: "Acme renewal renew contract expiration renewal date", mode: "hybrid" },
    });
    expect(fallback.isError).not.toBe(true);
    const fallbackText = (fallback.content as Array<{ type: string; text?: string }>).find(
      (item) => item.type === "text",
    )!.text!;
    const results = JSON.parse(fallbackText);
    expect(results.searchMode).toBe("keyword");
    expect(results.entries.map((entry: { id: string }) => entry.id)).toEqual([saved[0]!.entryId]);
    const retained = await client.callTool({
      name: "knowledge_get",
      arguments: { entryId: saved[0]!.entryId },
    });
    expect(JSON.stringify(retained)).toContain("1 December 2026");
    const read = async (args: Record<string, unknown>) => {
      const result = await client.callTool({
        name: "knowledge_get",
        arguments: { entryId: saved[0]!.entryId, ...args },
      });
      expect(result.isError).not.toBe(true);
      return JSON.parse(
        (result.content as Array<{ type: string; text?: string }>).find(
          (item) => item.type === "text",
        )!.text!,
      );
    };
    const content = "Acme workspace terms. Renewal date: 1 December 2026.";
    // An ordinary read is unchanged: the whole short text, no find block.
    const plain = await read({});
    expect(plain.revision.entry.content).toBe(content);
    expect(plain.contentRange).toEqual({
      start: 0,
      end: content.length,
      total: content.length,
      nextOffset: null,
    });
    expect(plain).not.toHaveProperty("find");
    // find reports where the words are and reads from there: a short page
    // leads with a quarter of its budget, so the match starts inside it.
    const offset = content.indexOf("Renewal date");
    const located = await read({ find: "renewal date", maxChars: 20 });
    expect(located.find).toEqual({
      mode: "phrase",
      matches: [{ at: offset, snippet: content }],
      more: false,
    });
    expect(located.contentRange.start).toBe(offset - 5);
    expect(located.revision.entry.content).toBe(content.slice(offset - 5, offset + 15));
    expect((await read({ offset, maxChars: 12 })).revision.entry.content).toBe("Renewal date");
    const missing = await read({ find: "indemnification" });
    expect(missing.revision.entry.content).toBe("");
    expect(missing.find).toEqual({ mode: "none", matches: [], more: false });
    const hidden = await client.callTool({
      name: "knowledge_get",
      arguments: { entryId: saved[1]!.entryId },
    });
    expect(JSON.stringify(hidden)).not.toContain("Acme personal terms");
  });
});
