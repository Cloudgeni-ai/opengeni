import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AgentInputItem } from "@openai/agents";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  readActiveSessionHistory,
  withWorkspaceRls,
} from "@opengeni/db";
import * as schema from "@opengeni/db/schema";
import { INITIAL_STATE, WIRES, prefixChat, type TurnTrigger } from "./fixtures/prefix-session";

// A chat's next request is built from its history as the database reads it
// back. Stored and read through PostgreSQL, the history must give every provider
// the same request prefix as the history the turns wrote.

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("history-database-read-prefix");
  if (!acquired) throw new Error("Real PostgreSQL required for the history read prefix guard");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 2 });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const MESSAGE: TurnTrigger = { kind: "message", text: "What is the status? «ø» \u2028 done" };

/** Store the history as the history sink does, then read it back for the model. */
async function roundTrip(items: readonly AgentInputItem[]): Promise<AgentInputItem[]> {
  const id = crypto.randomUUID();
  const {
    workspaceGrants: [grant],
  } = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: id,
    accountName: "History read prefix",
    workspaceExternalSource: "test",
    workspaceExternalId: id,
    workspaceName: "History read prefix",
    subjectId: id,
  });
  if (!grant) throw new Error("Missing fixture grant");
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await withWorkspaceRls(client.db, grant.workspaceId, async (db) => {
    await db.insert(schema.sessionHistoryItems).values(
      items.map((item, position) => ({
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: session.id,
        turnId: null,
        position,
        item: item as unknown as Record<string, unknown>,
      })),
    );
  });
  return (await readActiveSessionHistory(client.db, grant.workspaceId, session.id)).items.map(
    (row) => row.item as unknown as AgentInputItem,
  );
}

for (const wire of WIRES) {
  describe(`${wire.name}: history read back from PostgreSQL`, () => {
    test("gives the next request the same prefix", async () => {
      const written = prefixChat(wire);
      const readBack = prefixChat(wire);
      for (const chat of [written, readBack]) {
        await chat.turn(INITIAL_STATE, MESSAGE);
        chat.addToolResult("call-status", "knowledge_search", 'Two tasks are open: "a" and «b».');
        await chat.turn(INITIAL_STATE, MESSAGE);
      }
      const items = readBack.historyItems();
      const read = await roundTrip(items);
      expect(JSON.stringify(read)).toBe(JSON.stringify(items));
      readBack.replaceHistory(read);
      await written.turn(INITIAL_STATE, MESSAGE);
      await readBack.turn(INITIAL_STATE, MESSAGE);
      expect(readBack.requests).toHaveLength(written.requests.length);
      for (const [index, request] of readBack.requests.entries()) {
        expect(request.prefix).toEqual(written.requests[index]!.prefix);
      }
      // The prefix covers the whole conversation the request sends.
      expect(readBack.requests.at(-1)!.prefix.items.join("\n")).toContain("Two tasks are open");
    }, 60_000);
  });
}
