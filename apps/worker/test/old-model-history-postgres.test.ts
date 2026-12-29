import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { forkWithStoredHistory, secretRedactionMatcherForValue } from "@opengeni/core";
import {
  createDb,
  deleteSessionTreeIfQuiescent,
  toPostgresLosslessJson,
  unarchiveSession,
} from "@opengeni/db";
import type { ObjectStorage } from "@opengeni/storage";
import {
  acquireSharedTestDatabase,
  grantDeferredRuntimeAccess,
  type SharedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { createOldModelHistoryActivities } from "../src/activities/old-model-history";
import { createSessionArchiveActivities } from "../src/activities/session-archive";
import { createTechnicalEventActivities } from "../src/activities/technical-events";
import type { ActivityServices } from "../src/activities/types";
import { memoryStorage, type OldChat, oldChats } from "./old-chats";

// docs/session-storage-lifecycle.md, "Old model history".

const TOKEN = "ghp_Fk3Q9zLm2Xv8Rt5Wy1Pn7Bc4Hd6Js0KaQe";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
let old: ReturnType<typeof oldChats>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("worker-old-model-history");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  await grantDeferredRuntimeAccess(shared.admin);
  for (const list of ["list_session_history_file_work_v1", "list_session_event_file_work_v1"]) {
    await shared.admin.unsafe(
      `grant execute on function opengeni_private.${list}(timestamptz, boolean, uuid[], integer) to opengeni_app`,
    );
  }
  client = createDb(shared.appUrl);
  old = oldChats(shared, client);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

beforeEach(() => old.clear());

/** As if the items that forks put back had been in their rows long enough. */
const rested = (chat: OldChat) =>
  old.direct(async (sql) => {
    await sql`update session_history_files set put_back_at = null
      where session_id = ${chat.sessionId}`;
  });

type Item = Record<string, unknown>;

/** Text that PostgreSQL can't compress away. */
const long = (seed: string) =>
  `${seed} ${Array.from({ length: 130 }, () => crypto.randomUUID()).join("")}`;

const says = (role: string, text: string): Item => ({
  type: "message",
  role,
  content: [{ type: role === "assistant" ? "output_text" : "input_text", text }],
});

const ANSWER = long("The answer");

/** One turn that a compaction has replaced since: four large items and three small ones. */
const REPLACED: Item[] = [
  says("user", "question"),
  { type: "reasoning", id: "rs_1", encrypted_content: long("sealed"), summary: [] },
  { type: "function_call", callId: "c1", name: "read", status: "completed", arguments: long("{") },
  {
    type: "function_call_result",
    providerData: { call_id: "c1", more: "x" },
    output: long('"\u2028"'),
  },
  says("developer", long("notes")),
  { type: "function_call", callId: "c2", name: "tool_search", arguments: "{}" },
  { type: "function_call_result", callId: "c2", output: "[]" },
  says("assistant", ANSWER),
];
const LARGE = 4;

async function addItems(chat: OldChat, items: Item[], active: boolean): Promise<void> {
  // PostgreSQL can't hold a NUL character, so such content is stored encoded.
  const list = items.map((item) =>
    JSON.stringify(item).includes("\\u0000")
      ? { item: JSON.stringify(toPostgresLosslessJson(item)), codec: 1 }
      : { item: JSON.stringify(item), codec: null },
  );
  await shared.admin`insert into session_history_items
      (account_id, workspace_id, session_id, turn_id, position, item_ordered,
        item_codec_version, active)
    select ${chat.accountId}, ${chat.workspaceId}, ${chat.sessionId}, ${chat.turnId},
      coalesce((select max(position) from session_history_items
        where session_id = ${chat.sessionId}), -1) + row.n,
      (row.entry ->> 'item')::json, (row.entry ->> 'codec')::integer, ${active}
    from jsonb_array_elements(${shared.admin.json(list as never)}::jsonb)
      with ordinality as row(entry, n) order by row.n`;
}

/** A chat whose old turn was compacted: `replaced`, then a short live summary. */
const compactedChat = (replaced = REPLACED, agedDays?: number) =>
  old.agedChat(async (chat) => {
    await shared.admin`update session_history_items set active = false
      where session_id = ${chat.sessionId}`;
    await addItems(chat, replaced, false);
    await addItems(chat, [says("user", "summary")], true);
  }, agedDays);

async function itemsOf(chat: OldChat) {
  return [
    ...(await shared.admin<
      { id: string; item: string; codec: number | null; call: string | null; file: string | null }[]
    >`select id::text as id, item_ordered::text as item, item_codec_version as codec,
        tool_call_id as call, item_file_id::text as file
      from session_history_items where session_id = ${chat.sessionId} order by position`),
  ];
}

async function filesOf(chat: OldChat) {
  return [
    ...(await shared.admin<{ key: string; moved: boolean; items: number }[]>`
      select object_key as key, moved_at is not null as moved, items
      from session_history_files where session_id = ${chat.sessionId} order by first_position`),
  ];
}

function worker(mode: "off" | "compare" | "move", storage?: object, scan?: number) {
  const services = async () =>
    ({
      db: client.db,
      bus: { publish: async () => undefined },
      objectStorage: storage,
      observability: { info: () => undefined, warn: () => undefined },
      settings: testSettings({
        modelHistoryStorage: mode,
        technicalEventStorage: mode,
        sessionArchiveEnabled: true,
        sessionArchiveIdleDays: 30,
      }),
    }) as unknown as ActivityServices;
  return {
    technicalEvents: createTechnicalEventActivities(services, { minRowsPerFile: 1 })
      .storeTechnicalEvents,
    pass: createOldModelHistoryActivities(services, {
      minRowsPerFile: 1,
      ...(scan ? { scan } : {}),
    }).storeOldModelHistory,
    archive: createSessionArchiveActivities(services),
  };
}

const scrub = (storage: object, chat: OldChat, dryRun: boolean) =>
  old.scrub(storage, secretRedactionMatcherForValue(TOKEN, "secret:test/token"), chat, dryRun);

const colleague = (chat: OldChat) => old.colleague(chat);
const fork: ReturnType<typeof oldChats>["fork"] = (...args) => old.fork(...args);

describe("old model history of live chats", () => {
  test("compare writes and checks the files, and every row stays", async () => {
    const chat = await compactedChat([...REPLACED, says("assistant", long("\u0000"))]);
    const before = await itemsOf(chat);
    const { objects, storage } = memoryStorage();
    const { pass } = worker("compare", storage, 4);
    expect(await pass()).toMatchObject({
      chats: 1,
      comparedRows: LARGE + 1,
      differentRows: 0,
      movedRows: 0,
      failedChats: 0,
    });
    expect(await itemsOf(chat)).toEqual(before);
    const files = await filesOf(chat);
    expect(files.length).toBeGreaterThan(1);
    expect(files.map((file) => file.key).sort()).toEqual([...objects.keys()].sort());
    expect(await pass()).toMatchObject({ chats: 0, comparedFiles: 0 });
  }, 120_000);

  test("move leaves what identifies a large item, and everything else as it was", async () => {
    const chat = await compactedChat();
    const before = await itemsOf(chat);
    const { storage } = memoryStorage();
    expect(await worker("move", storage).pass()).toMatchObject({
      movedRows: LARGE,
      differentRows: 0,
      failedChats: 0,
    });
    const after = await itemsOf(chat);
    expect(after.map((row) => [row.id, row.call])).toEqual(before.map((row) => [row.id, row.call]));
    expect(after.filter((row) => row.file === null)).toEqual(
      before.filter((_, index) => after[index]!.file === null),
    );
    expect(after.filter((row) => row.file).map((row) => JSON.parse(row.item))).toEqual([
      { type: "reasoning", id: "rs_1" },
      { type: "function_call", callId: "c1", name: "read", status: "completed" },
      { type: "function_call_result", providerData: { call_id: "c1" } },
      { type: "message", role: "assistant" },
    ]);
    // A moved item can never be sent to the model again.
    await expect(
      Promise.resolve(shared.admin`update session_history_items set active = true
        where session_id = ${chat.sessionId}`),
    ).rejects.toThrow("session_history_items_item_file_check");
    await shared.admin`update session_history_storage set check_after = now()`;
    expect(await worker("move", storage).pass()).toMatchObject({ chats: 1, comparedFiles: 0 });
  }, 120_000);

  test("older rows without a call ID move, and get the one their item gives", async () => {
    const text = long("older");
    const items: [Item, string | null][] = [
      [{ type: "function_call", callId: "a", call_id: "b", id: "c", arguments: text }, "a"],
      [{ type: "shell_call", callId: "", call_id: "b", id: "c", action: text }, "b"],
      [
        {
          type: "shell_call_output",
          callId: 7,
          providerData: { callId: "d" },
          id: "c",
          output: text,
        },
        "d",
      ],
      [
        { type: "function_call_result", providerData: { callId: "", call_id: "e" }, output: text },
        "e",
      ],
      [{ type: "computer_call", providerData: "none", id: "c", action: text }, "c"],
      [{ type: "tool_search_output", output: text }, null],
      [{ type: "reasoning", id: "c", encrypted_content: text }, null],
    ];
    const chat = await compactedChat(items.map(([item]) => item));
    const before = await itemsOf(chat);
    // What the trigger gave them when they were written.
    const ids = before.slice(-1 - items.length, -1).map((row) => row.call);
    expect(ids).toEqual(items.map(([, id]) => id));
    await old.direct(async (sql) => {
      await sql`update session_history_items set tool_call_id = null
        where session_id = ${chat.sessionId}`;
    });
    const { storage } = memoryStorage();
    expect(await worker("move", storage).pass()).toMatchObject({
      movedRows: items.length,
      differentRows: 0,
      failedChats: 0,
    });
    expect((await itemsOf(chat)).filter((row) => row.file).map((row) => row.call)).toEqual(ids);
    await fork(chat, storage);
    expect(await itemsOf(chat)).toEqual(before);
  }, 120_000);

  test("an item whose call ID would change keeps its file from moving", async () => {
    const chat = await compactedChat();
    await old.direct(async (sql) => {
      await sql`update session_history_items set tool_call_id = 'other'
        where session_id = ${chat.sessionId} and item_ordered ->> 'type' = 'function_call'
          and tool_call_id = 'c1'`;
    });
    const before = await itemsOf(chat);
    const { storage } = memoryStorage();
    const { movedRows, differentRows } = await worker("move", storage).pass();
    expect(movedRows).toBe(0);
    expect(differentRows).toBeGreaterThan(0);
    expect(await itemsOf(chat)).toEqual(before);
  }, 120_000);

  test("what may still be needed stays", async () => {
    const { objects, storage } = memoryStorage();
    await compactedChat(REPLACED, 13);
    const live = await old.agedChat((chat) => addItems(chat, REPLACED, true));
    const remote = await compactedChat();
    const opaque = await compactedChat();
    const failed = await compactedChat();
    const waiting = await compactedChat();
    await old.direct(async (sql) => {
      await sql`update sessions set codex_compaction_mode = 'remote_v2'
        where id = ${remote.sessionId}`;
      await sql`update session_turns set status = 'failed' where session_id = ${failed.sessionId}`;
      await sql`update session_turns set status = 'waiting_capacity', finished_at = null
        where session_id = ${waiting.sessionId}`;
    });
    await addItems(opaque, [{ type: "compaction", encrypted_content: "sealed" }], true);
    expect(await worker("move", storage).pass()).toMatchObject({
      comparedFiles: 0,
      movedRows: 0,
      failedChats: 0,
    });
    expect((await itemsOf(live)).every((row) => row.file === null)).toBe(true);
    expect(objects.size).toBe(0);
  }, 240_000);

  test("one item that changed since it was compared keeps its file from moving", async () => {
    const chat = await compactedChat();
    const { storage } = memoryStorage();
    await worker("compare", storage, 4).pass();
    const files = await filesOf(chat);
    expect(files.length).toBeGreaterThan(1);
    await old.direct(async (sql) => {
      await sql`update session_history_items
        set item_ordered = ${JSON.stringify(says("assistant", long("changed")))}::json
        where session_id = ${chat.sessionId} and item_ordered::text like '%The answer%'`;
    });
    expect(await worker("move", storage).pass()).toMatchObject({
      differentRows: 1,
      movedRows: LARGE,
      failedChats: 0,
    });
    expect((await old.queuedObjects()).get(files.at(-1)!.key)).toBe(true);
  }, 120_000);

  test("an early file is written again although a later one has moved", async () => {
    const chat = await compactedChat();
    const { storage } = memoryStorage();
    await worker("compare", storage, 4).pass();
    const [early, ...later] = await filesOf(chat);
    expect(later.length).toBeGreaterThan(0);
    // Out of the way while the later files move.
    const [kept] = await shared.admin<{ row: string }[]>`
      select row_to_json(f)::text as row from session_history_files f
      where object_key = ${early!.key}`;
    await old.direct(async (sql) => {
      await sql`delete from session_history_files where object_key = ${early!.key}`;
    });
    expect(await worker("move", storage).pass()).toMatchObject({
      movedRows: LARGE - early!.items,
    });
    const changed = { type: "reasoning", id: "rs_1", encrypted_content: long("changed") };
    await old.direct(async (sql) => {
      await sql`insert into session_history_files
        select * from json_populate_record(null::session_history_files, ${kept!.row}::text::json)`;
      await sql`update session_history_items
        set item_ordered = ${JSON.stringify(changed)}::text::json
        where session_id = ${chat.sessionId} and item_ordered ->> 'type' = 'reasoning'`;
    });
    const { pass } = worker("move", storage);
    expect(await pass()).toMatchObject({ differentRows: 1, failedChats: 0 });
    await shared.admin`update session_history_storage set check_after = now()`;
    expect(await pass()).toMatchObject({ differentRows: 0, failedChats: 0 });
    expect((await itemsOf(chat)).filter((row) => row.file)).toHaveLength(LARGE);
    const files = await filesOf(chat);
    expect(files.every((file) => file.moved)).toBe(true);
    expect(files.map((file) => file.key)).toEqual(
      expect.arrayContaining(later.map((file) => file.key)),
    );
  }, 120_000);

  test("a fork puts the items it needs back first", async () => {
    const chat = await compactedChat();
    const before = await itemsOf(chat);
    const { objects, storage } = memoryStorage();
    await worker("move", storage).pass();
    const [file] = await filesOf(chat);

    // Storage is down: the fork fails, and nothing has changed.
    const moved = await itemsOf(chat);
    await expect(fork(chat, null)).rejects.toMatchObject({ status: 503 });
    const down = {
      ...storage,
      headObject: async () => {
        throw new Error("down");
      },
    };
    await expect(fork(chat, down)).rejects.toMatchObject({ status: 503 });
    expect(await itemsOf(chat)).toEqual(moved);
    // So it does when files are still needed after every round.
    await expect(
      forkWithStoredHistory(
        { db: client.db, objectStorage: storage as unknown as ObjectStorage },
        chat,
        () => Promise.reject(Object.assign(new Error("files"), { code: "OGF04", detail: "gone" })),
      ),
    ).rejects.toMatchObject({ status: 503 });

    const copy = await fork(chat, storage);
    expect(await itemsOf(chat)).toEqual(before);
    expect(
      (await itemsOf({ ...chat, sessionId: copy.sessionId })).map((row) => [row.item, row.file]),
    ).toEqual(before.map((row) => [row.item, null]));
    // The copy in storage stays. The items rest in their rows as long as new ones wait,
    // and then a pass compares the copy and uses it again.
    expect(await filesOf(chat)).toEqual([{ ...file!, moved: false }]);
    expect(await worker("move", storage).pass()).toMatchObject({ chats: 0, movedRows: 0 });
    expect(await itemsOf(chat)).toEqual(before);
    await rested(chat);
    expect(await worker("move", storage).pass()).toMatchObject({
      movedRows: LARGE,
      comparedFiles: 0,
      differentRows: 0,
    });
    expect(await itemsOf(chat)).toEqual(moved);
    expect(await filesOf(chat)).toEqual([file!]);
    expect((await old.queuedObjects()).size).toBe(0);
    expect(objects.size).toBe(1);
  }, 120_000);

  test("somebody without access to the chat reads nothing from storage", async () => {
    const [chat, other] = [await compactedChat(), await compactedChat()];
    const { storage } = memoryStorage();
    await worker("move", storage).pass();
    const moved = await itemsOf(chat);
    let reads = 0;
    const counted = {
      ...storage,
      headObject: async (key: string) => {
        reads += 1;
        return await storage.headObject(key);
      },
    };
    await expect(fork(chat, counted, undefined, await colleague(other))).rejects.not.toMatchObject({
      status: 503,
    });
    expect(reads).toBe(0);
    expect(await itemsOf(chat)).toEqual(moved);
    await fork(chat, counted);
    expect(reads).toBeGreaterThan(0);
  }, 120_000);

  test("storage that fails halfway through a fork leaves every item whole or in its file", async () => {
    const chat = await compactedChat();
    const before = await itemsOf(chat);
    const { storage } = memoryStorage();
    await worker("move", storage, 4).pass();
    const files = await filesOf(chat);
    expect(files.length).toBeGreaterThan(1);
    const failing = {
      ...storage,
      headObject: async (key: string) => {
        if (key === files.at(-1)!.key) throw new Error("down");
        return await storage.headObject(key);
      },
    };
    await expect(fork(chat, failing)).rejects.toMatchObject({ status: 503 });
    const half = await itemsOf(chat);
    expect(half.filter((row) => row.file)).toHaveLength(files.at(-1)!.items);
    expect(half.filter((row) => !row.file)).toEqual(
      before.filter((_, index) => !half[index]!.file),
    );
    const copy = await fork(chat, storage);
    expect((await itemsOf({ ...chat, sessionId: copy.sessionId })).map((row) => row.item)).toEqual(
      before.map((row) => row.item),
    );
  }, 120_000);

  test("forks while the items are being moved out copy them whole", async () => {
    const chat = await compactedChat();
    const before = await itemsOf(chat);
    const whole = before.map((row) => row.item);
    const { storage } = memoryStorage();
    const { pass } = worker("move", storage, 4);
    const people = [await colleague(chat), await colleague(chat)];
    for (let round = 0; round < 6; round += 1) {
      await rested(chat);
      const [, ...copies] = await Promise.all([
        pass(),
        ...people.map((person) => fork(chat, storage, undefined, person)),
      ]);
      for (const copy of copies) {
        const { sessionId } = copy as { sessionId: string };
        expect((await itemsOf({ ...chat, sessionId })).map((row) => row.item)).toEqual(whole);
      }
    }
    expect(await pass()).toMatchObject({ differentRows: 0, failedChats: 0 });
    await fork(chat, storage);
    expect(await itemsOf(chat)).toEqual(before);
  }, 180_000);

  test("a fork at an old message finds it although its text had moved", async () => {
    const chat = await old.agedChat(async (created) => {
      await shared.admin`delete from session_history_items where session_id = ${created.sessionId}`;
      await addItems(created, REPLACED, false);
      await addItems(created, [says("user", "summary")], true);
    });
    const [row] = await shared.admin<{ sequence: number; position: string }[]>`
      select (select max(sequence) from session_events where session_id = ${chat.sessionId})
          as sequence,
        (select max(position) from session_history_items where session_id = ${chat.sessionId})::text
          as position`;
    const events = await shared.admin<{ id: string; type: string }[]>`insert into session_events
        (account_id, workspace_id, session_id, turn_id, sequence, type, payload)
      select ${chat.accountId}, ${chat.workspaceId}, ${chat.sessionId}, ${chat.turnId},
        ${row!.sequence} + e.n, e.type, e.payload
      from (values (1, 'agent.message.completed', ${shared.admin.json({ text: ANSWER, messageId: "m1" })}::jsonb),
        (2, 'session.context.compacted', jsonb_build_object(
          'summaryPosition', ${row!.position}::numeric, 'replacementFromPosition', ${row!.position}::numeric)))
        as e(n, type, payload)
      returning id::text as id, type`;
    const message = events.find((event) => event.type === "agent.message.completed")!.id;
    const before = await itemsOf(chat);
    const { storage } = memoryStorage();
    // Several files, so the turn and the rest of its history are asked for apart.
    expect(await worker("move", storage, 4).pass()).toMatchObject({ movedRows: LARGE });
    const copy = await fork(chat, storage, message);
    expect(
      (await itemsOf({ ...chat, sessionId: copy.sessionId })).map((item) => item.item),
    ).toEqual(before.slice(0, -1).map((item) => item.item));
    expect(await itemsOf(chat)).toEqual(before);
  }, 120_000);

  test("archiving and restoring keep moved items in their file, compared ones in the rows", async () => {
    const { objects, storage } = memoryStorage();
    const moved = await compactedChat(REPLACED, 40);
    await worker("move", storage).pass();
    const compared = await compactedChat(REPLACED, 40);
    const { pass, archive } = worker("compare", storage);
    await pass();
    const before = [await itemsOf(moved), await itemsOf(compared)];
    const files = await filesOf(moved);
    expect(await archive.archiveIdleSessions()).toMatchObject({ archived: 2, failed: 0 });
    expect(await filesOf(moved)).toEqual(files);
    expect(await filesOf(compared)).toEqual([]);
    for (const chat of [moved, compared]) {
      expect((await unarchiveSession(client.db, chat))?.outcome).toBe("restoring");
      expect(await archive.restoreArchivedSessions(chat)).toEqual({ restored: 1 });
    }
    expect([await itemsOf(moved), await itemsOf(compared)]).toEqual(before);
    expect(objects.has(files[0]!.key)).toBe(true);
    expect(await worker("move", storage).pass()).toMatchObject({
      movedRows: LARGE,
      differentRows: 0,
      failedChats: 0,
    });
  }, 180_000);

  test("deleting a chat or its workspace deletes the stored items", async () => {
    const { objects, storage } = memoryStorage();
    const [chat, inWorkspace] = [await compactedChat(), await compactedChat()];
    await worker("move", storage).pass();
    expect(objects.size).toBe(2);
    expect((await deleteSessionTreeIfQuiescent(client.db, chat)).status).toBe("deleted");
    await shared.admin`delete from workspaces where id = ${inWorkspace.workspaceId}`;
    expect([...(await old.queuedObjects()).values()]).toEqual([true, true]);
  }, 120_000);

  test("a secret scrub reaches moved items, and a fork gets them scrubbed", async () => {
    const chat = await compactedChat([
      says("assistant", long(`token ${TOKEN}`)),
      says("assistant", long(`\u0000 token ${TOKEN}`)),
    ]);
    const { storage } = memoryStorage();
    await worker("move", storage).pass();
    const applied = await scrub(storage, chat, false);
    expect(applied.failures).toEqual([]);
    expect(applied.tables.model_history_files).toMatchObject({ rowsChanged: 2 });
    expect((await scrub(storage, chat, true)).tables.model_history_files!.rowsMatched).toBe(0);
    await fork(chat, storage);
    const back = JSON.stringify(await itemsOf(chat));
    expect(back).not.toContain(TOKEN);
    expect(back).toContain("token");
  }, 120_000);

  test.each([
    { early: "cleans the file", down: false },
    { early: "can't read the file", down: true },
  ])(
    "a fork between the rows and the files of a scrub is reported when the first read $early",
    async ({ down }) => {
      const chat = await old.agedChat(async (created) => {
        await shared.admin`update session_history_items set active = false
          where session_id = ${created.sessionId}`;
        await addItems(created, [says("assistant", long(`token ${TOKEN}`))], false);
        await addItems(created, [says("user", "summary")], true);
        await shared.admin`insert into session_events
            (account_id, workspace_id, session_id, turn_id, sequence, type, payload)
          select ${created.accountId}, ${created.workspaceId}, ${created.sessionId},
            ${created.turnId}, max(sequence) + 1, 'turn.startup.phase.started',
            '{"phase":"model"}'::jsonb
          from session_events where session_id = ${created.sessionId}`;
      });
      const { storage } = memoryStorage();
      const { pass, technicalEvents } = worker("move", storage);
      expect(await pass()).toMatchObject({ movedRows: 1 });
      expect(await technicalEvents()).toMatchObject({ movedRows: 1 });
      const [history] = await filesOf(chat);

      // The technical events are read after the rows, before the model history.
      let forked = false;
      const between = {
        ...storage,
        getObjectRange: async (input: Parameters<typeof storage.getObjectRange>[0]) => {
          if (down && !forked && input.key === history!.key) throw new Error("down");
          if (!forked && input.key.startsWith("session-events/")) {
            forked = true;
            await fork(chat, storage);
          }
          return await storage.getObjectRange(input);
        },
      };
      const report = await scrub(between, chat, false);
      expect(forked).toBe(true);
      expect(await filesOf(chat)).toMatchObject([{ moved: false }]);
      expect(report.failures).toEqual([
        { sessionId: chat.sessionId, table: "model_history_files", code: "stored_file_changed" },
      ]);
      expect(JSON.stringify(await itemsOf(chat)).includes(TOKEN)).toBe(down);
      expect((await scrub(storage, chat, false)).failures).toEqual([]);
      expect(JSON.stringify(await itemsOf(chat))).not.toContain(TOKEN);
      await rested(chat);
      expect(await pass()).toMatchObject({ movedRows: 1, differentRows: 0 });
      expect((await scrub(storage, chat, true)).tables.model_history_files!.rowsMatched).toBe(0);
    },
    120_000,
  );
});
