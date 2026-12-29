// What an agent reads of `task_set` and `task_read` is what the design holds,
// where it was approved and its tokens counted.
import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { type AccessGrant, Permission } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import { testSettings } from "@opengeni/testing/settings";
import { readFileSync } from "node:fs";
import { buildOpenGeniMcpServer } from "../src/mcp/server";

const design = readFileSync(
  new URL("../../../docs/design/agent-tasks.md", import.meta.url),
  "utf8",
);

/** The part of the document under this heading. */
const under = (heading: string) => design.split(`\n${heading}\n`)[1]!.split(/\n##+ /)[0]!;

/** Its quoted text, with the lines of a paragraph joined. */
const quoted = (part: string) =>
  part
    .split("\n")
    .filter((line) => line.startsWith(">"))
    .map((line) => line.slice(1).trim())
    .join("\n")
    .split(/\n\n+/)
    .map((paragraph) => paragraph.replaceAll("\n", " "))
    .join("\n\n");

test("the tools of tasks are listed with the texts and schemas of the design", async () => {
  const id = crypto.randomUUID();
  const names = ["task_set", "task_read"] as const;
  const server = buildOpenGeniMcpServer(
    { settings: testSettings(), db: {} } as unknown as ApiRouteDeps,
    {
      accountId: id,
      workspaceId: id,
      subjectId: "worker:first-party-mcp",
      permissions: [...Permission.options],
      principalKind: "agent_attempt",
      metadata: {
        sessionId: id,
        turnId: id,
        attemptId: id,
        executionGeneration: 1,
        firstPartyMcpTools: ["goal_set", "session_create", ...names],
      },
    } as AccessGrant,
    { agentTasks: true },
  );
  const [near, far] = InMemoryTransport.createLinkedPair();
  const reader = new Client({ name: "reader", version: "1" });
  await server.connect(far);
  await reader.connect(near);
  const { tools } = await reader.listTools();
  await reader.close();

  const schemas = JSON.parse(under("### `task_set`").match(/```json\n([\s\S]*?)\n```/)![1]!);
  for (const name of names) {
    const { description, inputSchema } = tools.find((tool) => tool.name === name)!;
    expect(description).toBe(quoted(under(`### \`${name}\``)));
    const { $schema: _, ...sent } = inputSchema as Record<string, unknown>;
    expect(sent).toEqual(schemas[name]);
  }
  const field = under("### `task` on `session_create`").match(/```json\n([\s\S]*?)\n```/)![1]!;
  const { inputSchema } = tools.find((tool) => tool.name === "session_create")!;
  expect(inputSchema.properties).toMatchObject(JSON.parse(field));
  expect(inputSchema.required ?? []).toEqual([]);
});
