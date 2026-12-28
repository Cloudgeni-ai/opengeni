import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  type AccessGrant,
  CODEMODE_IGNORED_ARGUMENTS_HEADER,
  type CodemodeOperation,
  FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY,
  FIRST_PARTY_TOOL_IGNORED_ARGUMENTS_META_KEY,
  ignoredToolArgumentsNote,
} from "@opengeni/contracts";
import type { Observability } from "@opengeni/observability";
import * as z4 from "zod/v4";

import { codemodeOperationResponse } from "../src/codemode";
import { contractToolInput } from "../src/mcp/contract-input";
import { FirstPartyMcpServer } from "../src/mcp/database-tool-failure";
import { PolicyMcpServer } from "../src/mcp/policy-server";

const workspaceId = "3f0e8c1a-5b7d-4c2e-9a10-6d1f2b3c4d5e";
const elsewhere = "9b2d7f64-0c3a-4e58-8f21-7a6b5c4d3e2f";
const grant = {
  accountId: crypto.randomUUID(),
  workspaceId,
  subjectId: "user:owner",
  permissions: ["sessions:read"],
  metadata: {},
} as unknown as AccessGrant;

const servers = {
  policy: () => new PolicyMcpServer(grant, crypto.randomUUID(), null),
  base: () =>
    new FirstPartyMcpServer({ name: "opengeni-files", version: "1" }, undefined, workspaceId),
};

const query = z4.string().optional().describe("Words to find.");

/** One tool on a first-party server, and what reached it. */
async function connect(server: FirstPartyMcpServer, inputSchema: unknown, name = "session_get") {
  const ran: unknown[] = [];
  server.registerTool(
    name,
    { description: "Read.", ...(inputSchema ? { inputSchema: inputSchema as never } : {}) },
    (async (args: unknown) => {
      ran.push(args);
      return { content: [{ type: "text" as const, text: '{"here":true}' }], _meta: { kept: 1 } };
    }) as never,
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "undeclared", version: "1" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const call = (args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  return { call, ran };
}

const text = (result: Awaited<ReturnType<Client["callTool"]>>) =>
  (result.content as { text: string }[]).map((block) => block.text).join("\n");

for (const [name, build] of Object.entries(servers)) {
  describe(`arguments a tool does not have, on the ${name} server`, () => {
    test("another workspace's workspaceId is refused before the tool runs", async () => {
      const { call, ran } = await connect(build(), { query });
      const refused = await call({ query: "x", workspaceId: elsewhere });
      expect(refused.isError).toBe(true);
      expect(text(refused)).toBe(
        "session_get works only in this workspace and has no workspaceId argument, so nothing was run.",
      );
      expect(refused._meta?.[FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY]).toBe(true);
      expect(ran).toEqual([]);
    });

    test("this workspace's own id is neither refused nor named", async () => {
      const { call, ran } = await connect(build(), { query });
      const plain = await call({ query: "x" });
      expect(await call({ query: "x", workspaceId })).toEqual(plain);
      expect(await call({ query: "x", workspaceId: workspaceId.toUpperCase() })).toEqual(plain);
      expect(ran).toEqual([{ query: "x" }, { query: "x" }, { query: "x" }]);
    });

    test("other names are marked beside the unchanged answer, without their values", async () => {
      const { call, ran } = await connect(build(), { query });
      const plain = await call({ query: "x" });
      const { _meta, ...answer } = await call({ query: "x", limt: "private value", workspaceId });
      expect(answer).toEqual({ content: plain.content });
      expect(_meta).toEqual({
        kept: 1,
        [FIRST_PARTY_TOOL_IGNORED_ARGUMENTS_META_KEY]: { names: ["limt"], more: 0 },
      });
      expect(ignoredToolArgumentsNote(_meta)).toBe("Ignored, not arguments of this tool: limt.");
      expect(ran).toEqual([{ query: "x" }, { query: "x" }]);
    });

    test("a schema error names them too, which explains a misspelled required argument", async () => {
      const { call } = await connect(build(), { sessionId: z4.string().describe("The chat.") });
      const failed = await call({ session_id: "a" });
      expect(failed.isError).toBe(true);
      expect(failed._meta?.[FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY]).toBe(true);
      expect(ignoredToolArgumentsNote(failed._meta)).toContain("session_id");
    });

    test("a tool that refuses unknown names itself keeps doing so", async () => {
      const contract = z4.object({ query });
      for (const schema of [contractToolInput(contract), contract.strict()]) {
        const { call, ran } = await connect(build(), schema);
        const refused = await call({ workspaceId: elsewhere });
        expect(text(refused)).toContain("works only in this workspace");
        const unknown = await call({ limt: 1 });
        expect(unknown.isError).toBe(true);
        expect(text(unknown)).toContain("limt");
        expect(ignoredToolArgumentsNote(unknown._meta)).toBeNull();
        expect(ran).toEqual([]);
        expect((await call({ query: "x", workspaceId })).isError).toBeUndefined();
        expect(ran).toEqual([{ query: "x" }]);
      }
    });

    test("a declared workspaceId, an open schema and a tool without arguments", async () => {
      const declared = await connect(build(), { workspaceId: z4.string().describe("Where.") });
      expect((await declared.call({ workspaceId: elsewhere })).isError).toBeUndefined();
      expect(declared.ran).toEqual([{ workspaceId: elsewhere }]);

      const open = await connect(build(), z4.object({ query }).loose());
      expect((await open.call({ workspaceId: elsewhere, limt: 1 }))._meta).toEqual({ kept: 1 });
      expect(open.ran).toEqual([{ workspaceId: elsewhere, limt: 1 }]);

      const none = await connect(build(), undefined);
      expect((await none.call({ workspaceId: elsewhere })).isError).toBe(true);
      expect(ignoredToolArgumentsNote((await none.call({ limt: 1 }))._meta)).toContain("limt");
    });
  });
}

test("a tool for app actions says where the other workspace goes instead", async () => {
  for (const tool of ["admin_actions_search", "admin_action_describe", "admin_action_call"]) {
    const { call, ran } = await connect(servers.base(), { query }, tool);
    const refused = await call({ query: "x", workspaceId: elsewhere });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toBe(
      `${tool} has no workspaceId argument, so nothing was run. Name the workspace in admin_action_call's pathParameters.workspaceId.`,
    );
    expect(ran).toEqual([]);
  }
});

test("each such call is counted for its tool, without the names", async () => {
  const counted: unknown[] = [];
  const sink = {
    error: () => undefined,
    incrementCounter: (entry: { name: string; labels?: Record<string, string> }) => {
      expect(entry.name).toBe("opengeni_mcp_undeclared_argument_calls_total");
      counted.push(entry.labels);
    },
  };
  const server = () =>
    new PolicyMcpServer(grant, crypto.randomUUID(), null, null, sink as unknown as Observability);
  const { call } = await connect(server(), { query });
  await call({ query: "x" });
  await call({ query: "x", workspaceId });
  await call({ query: "x", workspaceId: elsewhere });
  await call({ query: "x", limt: 1, size: 2 });
  const strict = await connect(server(), contractToolInput(z4.object({ query })));
  await strict.call({ limt: 1 });
  expect(counted).toEqual([
    { tool: "session_get", outcome: "refused" },
    { tool: "session_get", outcome: "ignored" },
    { tool: "session_get", outcome: "refused" },
  ]);
});

describe("what a script client gets", () => {
  const operation = (serverId: string, _meta?: Record<string, unknown>) =>
    ({
      identity: { serverId, toolName: "session_get" },
      result: { content: [{ type: "text", text: "{}" }], ...(_meta ? { _meta } : {}) },
    }) as unknown as CodemodeOperation;
  const mark = {
    [FIRST_PARTY_TOOL_IGNORED_ARGUMENTS_META_KEY]: { names: ["størrelse"], more: 0 },
  };

  test("the operation as if nothing was ignored, and the sentence in an ASCII header", () => {
    const plain = operation("opengeni");
    expect(codemodeOperationResponse(plain)).toEqual({ operation: plain, headers: {} });
    const marked = codemodeOperationResponse(operation("opengeni", mark));
    expect(marked.operation).toEqual(plain);
    const header = marked.headers[CODEMODE_IGNORED_ARGUMENTS_HEADER]!;
    expect(header).toMatch(/^[\x20-\x7e]+$/);
    expect(JSON.parse(header)).toBe("Ignored, not arguments of this tool: størrelse.");
    const kept = codemodeOperationResponse(operation("opengeni", { ...mark, kept: 1 }));
    expect(kept.operation).toEqual(operation("opengeni", { kept: 1 }));
  });

  test("never a sentence from a server Opengeni does not serve", () => {
    expect(codemodeOperationResponse(operation("crm", mark)).headers).toEqual({});
  });
});
