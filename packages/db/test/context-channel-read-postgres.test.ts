import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { and, eq, sql } from "drizzle-orm";
import { bootstrapWorkspace, createDb, createSession, withWorkspaceRls } from "../src/index";
import * as schema from "../src/schema";
import {
  type ReadableContextChannel,
  readSessionContextChannel,
} from "../src/sessions/context-channel-read";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const db = await acquireSharedTestDatabase("context-channel-read");
  if (!db) throw new Error("test postgres unavailable");
  shared = db;
  client = createDb(db.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const starting = (prefix: string) => (item: Record<string, unknown>) =>
  typeof item.content === "string" && item.content.startsWith(prefix)
    ? item.content.slice(prefix.length)
    : null;
/** A full item replaces the text, an update adds to it. */
const LIST: ReadableContextChannel = {
  contentPrefix: "[full]",
  read: starting("[full]"),
  update: {
    contentPrefix: "[more]",
    read: starting("[more]"),
    apply: (text, update) => `${text}+${update}`,
  },
};
const PLAIN: ReadableContextChannel = { contentPrefix: "[plain]", read: starting("[plain]") };

const WORK_ROWS = 4_000;
const work = {
  type: "function_call_result",
  callId: "call",
  output: { type: "text", text: "a result" },
};
const developer = (content: string) => ({ type: "message", role: "developer", content });

/** A long chat: channel items far apart among thousands of tool results. */
async function longChat() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "channels",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "channels",
    subjectId: `subject-${suffix}`,
  });
  const { accountId, workspaceId } = access.workspaceGrants[0]! as {
    accountId: string;
    workspaceId: string;
  };
  const session = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "low",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const insert = async (position: number, item: unknown, active = true) => {
    const id = crypto.randomUUID();
    await shared.admin`
      insert into session_history_items (id, account_id, workspace_id, session_id, position, item_ordered, active)
      values (${id}, ${accountId}, ${workspaceId}, ${session.id}, ${position},
        ${JSON.stringify(item)}::text::jsonb, ${active})`;
    return id;
  };
  await shared.admin`
    insert into session_history_items (account_id, workspace_id, session_id, position, item_ordered, active)
    select ${accountId}, ${workspaceId}, ${session.id}, 100000 + n,
      ${JSON.stringify(work)}::text::jsonb, n % 2 = 0
    from generate_series(1, ${WORK_ROWS}) n`;
  const scope = and(
    eq(schema.sessionHistoryItems.workspaceId, workspaceId),
    eq(schema.sessionHistoryItems.sessionId, session.id),
  );
  /** The read under row security, with the history rows it had to visit. */
  const read = (channel: ReadableContextChannel, frozenId?: string) =>
    withWorkspaceRls(client.db, workspaceId, async (tx) => {
      const visited = async () => {
        const [row] = (await tx.execute(sql`
          select seq_tup_read + idx_tup_fetch as rows from pg_stat_xact_user_tables
          where relname = 'session_history_items'`)) as unknown as { rows: string }[];
        return Number(row!.rows);
      };
      const before = await visited();
      const result = await readSessionContextChannel(tx, scope, channel, frozenId);
      return {
        id: result.previous?.id,
        text: result.previousText,
        rows: (await visited()) - before,
      };
    });
  return { insert, read };
}

test("a channel is read without visiting the rest of a long chat", async () => {
  const chat = await longChat();
  await shared.admin`analyze session_history_items`;
  // No channel item at all: the most common read, once per turn and channel.
  expect(await chat.read(LIST)).toEqual({ id: undefined, text: null, rows: 0 });

  await chat.insert(100_100.5, developer("[full]a"), false);
  await chat.insert(100_900.5, developer("[more]b"), false);
  const frozen = await chat.insert(102_000.5, developer("[more]c"), false);
  await chat.insert(102_100.5, developer("[more]d"), false);
  await chat.insert(103_000.5, developer("[full]e"));
  const newest = await chat.insert(103_900.5, developer("[more]f"));
  const plain = await chat.insert(100_200.5, developer("[plain]g"));

  // Frozen before a compaction: its full item and the updates up to it.
  const resumed = await chat.read(LIST, frozen);
  expect(resumed).toMatchObject({ id: frozen, text: "a+b+c" });
  const live = await chat.read(LIST);
  expect(live).toMatchObject({ id: newest, text: "e+f" });
  const single = await chat.read(PLAIN);
  expect(single).toMatchObject({ id: plain, text: "g" });
  // Seven developer messages among 4,000 rows, read at most three times over.
  for (const read of [resumed, live, single]) expect(read.rows).toBeLessThan(25);
});

test("only developer messages belong to a channel", async () => {
  const chat = await longChat();
  await chat.insert(200_001, { type: "message", role: "user", content: "[plain]user" });
  await chat.insert(200_002, { type: "reasoning", content: "[plain]reasoning" });
  await chat.insert(200_003, {
    type: "function_call_result",
    callId: "x",
    role: "developer",
    content: "[plain]result",
  });
  await chat.insert(200_004, developer("[other]text"));
  await chat.insert(200_005, developer("[plain]inactive"), false);
  expect((await chat.read(PLAIN)).text).toBeNull();
  const id = await chat.insert(200_000, developer("[plain]yes"));
  expect(await chat.read(PLAIN)).toMatchObject({ id, text: "yes" });
});
