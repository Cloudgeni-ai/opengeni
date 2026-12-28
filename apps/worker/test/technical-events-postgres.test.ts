import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { secretRedactionMatcherForValue } from "@opengeni/core";
import {
  createDb,
  deleteSessionTreeIfQuiescent,
  listSessionEventPage,
  readSessionEventStorageGapEnd,
  readSessionEventsToStore,
  sessionEventFiles,
  toPostgresLosslessJson,
  unarchiveSession,
} from "@opengeni/db";
import {
  acquireSharedTestDatabase,
  grantDeferredRuntimeAccess,
  type SharedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import postgres from "postgres";
import { createSessionArchiveActivities } from "../src/activities/session-archive";
import { createTechnicalEventActivities } from "../src/activities/technical-events";
import type { ActivityServices } from "../src/activities/types";
import { restoreTechnicalEvents } from "../../../scripts/operator/restore-technical-events";
import { memoryStorage, type OldChat, oldChats } from "./old-chats";

// docs/session-storage-lifecycle.md, "Old technical events".

const GRANT =
  "grant execute on function opengeni_private.list_session_event_file_work_v1(timestamptz, boolean, uuid[], integer) to opengeni_app";
const TOKEN = "ghp_Fk3Q9zLm2Xv8Rt5Wy1Pn7Bc4Hd6Js0KaQe";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
let old: ReturnType<typeof oldChats>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("worker-technical-events");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  await grantDeferredRuntimeAccess(shared.admin);
  await shared.admin.unsafe(GRANT);
  client = createDb(shared.appUrl);
  old = oldChats(shared, client);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

// Every pass takes every chat, so each test starts without the last one's.
beforeEach(async () => {
  await shared.admin`delete from workspaces`;
  await shared.admin`delete from opengeni_private.session_archive_object_deletions`;
});

type Payload = Record<string, unknown>;

/** What one model answer leaves behind: six technical events and three others. */
const ANSWER: [string, Payload][] = [
  ["turn.startup.phase.started", { phase: "model" }],
  ["turn.startup.phase.completed", { phase: "model", durationMs: 1.5 }],
  ["agent.model.request", { phase: "started" }],
  ["agent.message.delta", { text: "Hel", messageId: "m1" }],
  ["agent.message.delta", { text: 'lo "\u2028"', messageId: "m1" }],
  ["agent.message.completed", { text: 'Hello "\u2028"', messageId: "m1" }],
  ["agent.reasoning.delta", { text: "thinking" }],
  ["codex.credential.selected", { reason: "test" }],
  ["agent.model.request", { phase: "completed" }],
];
const TECHNICAL_IN_ANSWER = 6;

const chatWithEvents = (events = ANSWER, agedDays?: number) =>
  old.agedChat((chat) => addEvents(chat, events), agedDays);
const direct: typeof old.direct = (body) => old.direct(body);
const queuedObjects = () => old.queuedObjects();
const scrubIn = (storage: object) => (chat: OldChat, dryRun: boolean) =>
  old.scrub(storage, secretRedactionMatcherForValue(TOKEN, "secret:test/token"), chat, dryRun);

async function addEvents(chat: OldChat, events: [string, Payload][]): Promise<void> {
  // PostgreSQL can't hold a NUL character, so such content is stored encoded.
  const list = events.map(([type, payload]) =>
    JSON.stringify(payload).includes("\\u0000")
      ? { type, payload: toPostgresLosslessJson(payload), codec: 1 }
      : { type, payload, codec: null },
  );
  await shared.admin`insert into session_events
      (account_id, workspace_id, session_id, turn_id, sequence, type, payload,
        payload_codec_version)
    select ${chat.accountId}, ${chat.workspaceId}, ${chat.sessionId}, ${chat.turnId},
      (select max(sequence) from session_events where session_id = ${chat.sessionId}) + e.n,
      e.event ->> 'type', e.event -> 'payload', (e.event ->> 'codec')::integer
    from jsonb_array_elements(${shared.admin.json(list as never)}::jsonb) with ordinality as e(event, n)
    order by e.n`;
}

async function eventsOf(chat: OldChat) {
  return [
    ...(await shared.admin<{ sequence: number; type: string; row: string }[]>`
      select sequence, type, row_to_json(e)::text as row from session_events e
      where session_id = ${chat.sessionId} order by sequence`),
  ];
}

const typesOf = async (chat: OldChat) => (await eventsOf(chat)).map((event) => event.type);

const isTechnical = (type: string) =>
  ["agent.model.request", "agent.message.delta"].includes(type) ||
  /^turn\.startup\.phase\.(started|completed)$/u.test(type);

async function filesOf(chat: OldChat) {
  return [
    ...(await shared.admin<
      { id: string; key: string; compared: boolean; moved: boolean; events: number }[]
    >`select id::text as id, object_key as key, compared_at is not null as compared,
        moved_at is not null as moved, events
      from session_event_files where session_id = ${chat.sessionId} order by first_sequence`),
  ];
}

function worker(input: {
  mode: "off" | "compare" | "move";
  storage?: object;
  scan?: number;
  min?: number;
  now?: () => number;
}) {
  const warnings: unknown[] = [];
  const services = async () =>
    ({
      db: client.db,
      bus: { publish: async () => undefined },
      objectStorage: input.storage,
      observability: {
        info: () => undefined,
        warn: (message: string, details?: object) => void warnings.push({ message, ...details }),
      },
      settings: testSettings({
        technicalEventStorage: input.mode,
        sessionArchiveEnabled: true,
        sessionArchiveIdleDays: 30,
      }),
    }) as unknown as ActivityServices;
  return {
    warnings,
    events: createTechnicalEventActivities(services, {
      minRowsPerFile: input.min ?? 1,
      ...(input.scan ? { scan: input.scan } : {}),
      ...(input.now ? { now: input.now } : {}),
    }).storeTechnicalEvents,
    archive: createSessionArchiveActivities(services),
  };
}

describe("old technical events of live chats", () => {
  test("compare writes and checks the files, and every row stays", async () => {
    const chat = await chatWithEvents([...ANSWER, ...ANSWER]);
    const before = await eventsOf(chat);
    const { objects, storage } = memoryStorage();
    const { events } = worker({ mode: "compare", storage, scan: 7 });
    expect(await events()).toMatchObject({
      chats: 1,
      comparedRows: before.filter((event) => isTechnical(event.type)).length,
      differentRows: 0,
      movedRows: 0,
      failedChats: 0,
    });
    expect(await eventsOf(chat)).toEqual(before);
    const files = await filesOf(chat);
    expect(files.length).toBeGreaterThan(1);
    expect(files.map((file) => file.key).sort()).toEqual([...objects.keys()].sort());
    // A second pass has nothing to do, and nor has one a week later.
    expect(await events()).toMatchObject({ chats: 0, comparedFiles: 0 });
    await shared.admin`update session_event_storage set check_after = now()`;
    expect(await events()).toMatchObject({ chats: 1, comparedFiles: 0, failedChats: 0 });
  }, 120_000);

  test("move deletes exactly the technical events, and readers step over them", async () => {
    const chat = await chatWithEvents();
    const before = await eventsOf(chat);
    const { storage } = memoryStorage();
    expect(await worker({ mode: "move", storage }).events()).toMatchObject({
      movedRows: TECHNICAL_IN_ANSWER,
      movedFiles: 1,
      failedChats: 0,
    });
    const kept = before.filter((event) => !isTechnical(event.type));
    expect(await eventsOf(chat)).toEqual(kept);
    expect(await filesOf(chat)).toMatchObject([{ moved: true, events: TECHNICAL_IN_ANSWER }]);
    const page = await listSessionEventPage(client.db, chat.workspaceId, chat.sessionId, {
      after: 0,
    });
    expect(page.events.map((event) => event.sequence)).toEqual(kept.map((event) => event.sequence));
    const first = before.find((event) => isTechnical(event.type))!;
    const next = kept.find((event) => event.sequence > first.sequence)!;
    expect(
      await readSessionEventStorageGapEnd(
        client.db,
        chat.workspaceId,
        chat.sessionId,
        first.sequence - 1,
      ),
    ).toBe(next.sequence - 1);
  }, 120_000);

  test("text without its whole message and what says why a turn failed stay", async () => {
    const { storage } = memoryStorage();
    // The model never answered: the started row stays too, since the timeline
    // draws the failure from both.
    const silent = await chatWithEvents([
      ["agent.model.request", { phase: "started" }],
      ["agent.model.request", { phase: "timed_out", durationMs: 30_000 }],
      // Other calls on the same turn, which aren't its answer.
      ["agent.model.usage", { purpose: "session-title", inputTokens: 10 }],
      ["agent.model.usage", { purpose: "compaction", inputTokens: 10 }],
    ]);
    expect(await worker({ mode: "move", storage }).events()).toMatchObject({ movedRows: 0 });
    expect((await typesOf(silent)).filter((type) => type === "agent.model.request")).toHaveLength(
      2,
    );

    const chat = await chatWithEvents([
      ["agent.message.delta", { text: "cut off", messageId: "m2" }],
      ["agent.message.delta", { text: "no message" }],
      ["turn.startup.phase.failed", { phase: "model" }],
      ["agent.model.request", { phase: "started" }],
      ["agent.model.request", { phase: "timed_out", durationMs: 30_000 }],
      ["agent.model.request", { phase: "failed", error: "\u0000 refused" }],
      ["agent.model.usage", { inputTokens: 10 }],
    ]);
    expect(await worker({ mode: "move", storage }).events()).toMatchObject({ movedRows: 1 });
    const left = await typesOf(chat);
    expect(left.filter((type) => type === "agent.message.delta")).toHaveLength(2);
    expect(left).toContain("turn.startup.phase.failed");
    expect(left.filter((type) => type === "agent.model.request")).toHaveLength(2);
  }, 120_000);

  test("off, a recent event and a turn that has not ended stop the walk", async () => {
    const { objects, storage } = memoryStorage();
    const aged = await chatWithEvents();
    expect(await worker({ mode: "off", storage }).events()).toMatchObject({ comparedFiles: 0 });
    await direct(
      async (sql) => void (await sql`delete from sessions where id = ${aged.sessionId}`),
    );

    const recent = await chatWithEvents(ANSWER, 13);
    const waiting = await chatWithEvents();
    await direct(async (sql) => {
      await sql`update session_turns set status = 'waiting_capacity', finished_at = null
        where session_id = ${waiting.sessionId}`;
    });
    const before = [await eventsOf(recent), await eventsOf(waiting)];
    expect(await worker({ mode: "move", storage }).events()).toMatchObject({ comparedFiles: 0 });
    expect([await eventsOf(recent), await eventsOf(waiting)]).toEqual(before);
    expect(objects.size).toBe(0);

    // Old and new events in one chat: only the old ones go.
    const mixed = await chatWithEvents();
    await addEvents(mixed, ANSWER);
    expect(await worker({ mode: "move", storage }).events()).toMatchObject({
      movedRows: TECHNICAL_IN_ANSWER,
    });
    expect((await typesOf(mixed)).filter(isTechnical)).toHaveLength(TECHNICAL_IN_ANSWER);
  }, 180_000);

  test("a chat's last few wait until there are enough for a file", async () => {
    const chat = await chatWithEvents();
    const { objects, storage } = memoryStorage();
    const { events } = worker({ mode: "move", storage, min: TECHNICAL_IN_ANSWER + 1 });
    expect(await events()).toMatchObject({ chats: 1, comparedFiles: 0 });
    expect(objects.size).toBe(0);
    await addEvents(chat, ANSWER);
    await direct(async (sql) => {
      await sql`update session_events set created_at = now() - interval '20 days'
        where session_id = ${chat.sessionId}`;
      await sql`update session_event_storage set check_after = now()`;
    });
    expect(await events()).toMatchObject({ movedFiles: 1, movedRows: 2 * TECHNICAL_IN_ANSWER });
  }, 120_000);

  test("one row that changed since it was compared keeps its file from moving", async () => {
    const chat = await chatWithEvents([...ANSWER, ...ANSWER]);
    const { storage } = memoryStorage();
    await worker({ mode: "compare", storage, scan: 7 }).events();
    const files = await filesOf(chat);
    const changed = (await eventsOf(chat)).filter((event) => isTechnical(event.type)).at(-1)!;
    await direct(async (sql) => {
      await sql`update session_events set payload = '{"phase": "changed"}'
        where session_id = ${chat.sessionId} and sequence = ${changed.sequence}`;
    });
    const before = await eventsOf(chat);
    // Every earlier file moves; the last one is written again and then moved.
    expect(await worker({ mode: "move", storage }).events()).toMatchObject({
      differentRows: 1,
      movedFiles: files.length,
      movedRows: 2 * TECHNICAL_IN_ANSWER,
      failedChats: 0,
    });
    expect((await queuedObjects()).get(files.at(-1)!.key)).toBe(true);
    expect(await eventsOf(chat)).toEqual(before.filter((event) => !isTechnical(event.type)));
  }, 120_000);

  test("storage that is missing, down or gives back something else changes no row", async () => {
    const chat = await chatWithEvents();
    const { storage } = memoryStorage();
    const before = await eventsOf(chat);
    const without = worker({ mode: "move" });
    expect(await without.events()).toMatchObject({ comparedFiles: 0, failedChats: 0 });
    expect(without.warnings).toHaveLength(1);
    const down = {
      ...storage,
      putObjectStream: async () => {
        throw new Error("down");
      },
    };
    expect(await worker({ mode: "move", storage: down }).events()).toMatchObject({
      failedChats: 1,
      movedRows: 0,
    });
    expect(await filesOf(chat)).toEqual([]);
    const lost = memoryStorage();
    expect(await worker({ mode: "compare", storage: lost.storage }).events()).toMatchObject({
      comparedFiles: 1,
    });
    lost.objects.clear();
    expect(await worker({ mode: "move", storage: lost.storage }).events()).toMatchObject({
      failedChats: 1,
      movedRows: 0,
    });
    expect(await eventsOf(chat)).toEqual(before);
  }, 120_000);

  test("a chat that fails or is deleted meanwhile does not hold up the others", async () => {
    const failing = await chatWithEvents(ANSWER, 30);
    const deleted = await chatWithEvents(ANSWER, 25);
    const other = await chatWithEvents();
    const { objects, storage } = memoryStorage();
    const flaky = {
      ...storage,
      putObjectStream: async (input: Parameters<typeof storage.putObjectStream>[0]) => {
        if (input.key.includes(failing.sessionId)) throw new Error("down");
        if (input.key.includes(deleted.sessionId)) {
          expect((await deleteSessionTreeIfQuiescent(client.db, deleted)).status).toBe("deleted");
        }
        await storage.putObjectStream(input);
      },
    };
    expect(await worker({ mode: "move", storage: flaky }).events()).toMatchObject({
      movedRows: TECHNICAL_IN_ANSWER,
      differentRows: 0,
      failedChats: 1,
    });
    expect([...objects.keys()]).toEqual((await filesOf(other)).map((file) => file.key));
  }, 180_000);

  test("nothing runs until the list is granted", async () => {
    const chat = await chatWithEvents();
    await shared.admin.unsafe(GRANT.replace("grant", "revoke").replace(" to ", " from "));
    try {
      const refused = worker({ mode: "move", storage: memoryStorage().storage });
      expect(await refused.events()).toMatchObject({ comparedFiles: 0 });
      expect(refused.warnings).toHaveLength(1);
      expect(await filesOf(chat)).toEqual([]);
    } finally {
      await shared.admin.unsafe(GRANT);
    }
  }, 120_000);

  test("archiving and restoring a chat leave its moved events in their file", async () => {
    const chat = await chatWithEvents(ANSWER, 40);
    const { objects, storage } = memoryStorage();
    const { events, archive } = worker({ mode: "move", storage });
    await events();
    const files = await filesOf(chat);
    expect(await archive.archiveIdleSessions()).toMatchObject({ archived: 1, failed: 0 });
    expect(await filesOf(chat)).toEqual(files);
    const archived = await eventsOf(chat);
    expect((await unarchiveSession(client.db, chat))?.outcome).toBe("restoring");
    expect(await archive.restoreArchivedSessions(chat)).toEqual({ restored: 1 });
    expect((await eventsOf(chat)).slice(0, archived.length)).toEqual(archived);
    expect(objects.has(files[0]!.key)).toBe(true);
    expect(await events()).toMatchObject({ movedRows: 0, failedChats: 0 });
  }, 180_000);

  test("the archive takes over a file that was only compared", async () => {
    const chat = await chatWithEvents(ANSWER, 40);
    const { storage } = memoryStorage();
    const { events, archive } = worker({ mode: "compare", storage });
    await events();
    const [file] = await filesOf(chat);
    expect(await archive.archiveIdleSessions()).toMatchObject({ archived: 1, failed: 0 });
    expect(await filesOf(chat)).toEqual([]);
    expect((await queuedObjects()).get(file!.key)).toBe(true);
    expect((await unarchiveSession(client.db, chat))?.outcome).toBe("restoring");
    expect(await archive.restoreArchivedSessions(chat)).toEqual({ restored: 1 });
    expect(await worker({ mode: "move", storage }).events()).toMatchObject({
      differentRows: 0,
      failedChats: 0,
    });
  }, 180_000);

  test("deleting a chat or its workspace deletes the stored events", async () => {
    const { objects, storage } = memoryStorage();
    const { events, archive } = worker({ mode: "move", storage });
    const [chat, inWorkspace] = [await chatWithEvents(), await chatWithEvents()];
    await events();
    expect(objects.size).toBe(2);
    expect((await deleteSessionTreeIfQuiescent(client.db, chat)).status).toBe("deleted");
    await shared.admin`delete from workspaces where id = ${inWorkspace.workspaceId}`;
    expect([...(await queuedObjects()).values()]).toEqual([true, true]);
    await archive.archiveIdleSessions();
    expect(objects.size).toBe(0);
  }, 120_000);

  test("a secret scrub reaches moved and compared events", async () => {
    const secret: [string, Payload][] = [
      ["agent.model.request", { phase: "completed", model: `token ${TOKEN}` }],
      ["agent.model.request", { phase: "completed", model: `\u0000 token ${TOKEN}` }],
      ["agent.model.request", { phase: "first_byte" }],
    ];
    const { objects, storage } = memoryStorage();
    const scrub = scrubIn(storage);
    const moved = await chatWithEvents(secret);
    await worker({ mode: "move", storage }).events();
    const [before] = await filesOf(moved);
    expect((await scrub(moved, true)).tables.technical_event_files).toEqual({
      rowsMatched: 2,
      rowsChanged: 0,
      matches: 2,
    });
    const applied = await scrub(moved, false);
    expect(applied.failures).toEqual([]);
    expect(applied.tables.technical_event_files).toMatchObject({ rowsChanged: 2 });
    const [next] = await filesOf(moved);
    expect((await queuedObjects()).get(before!.key)).toBe(true);
    expect((await scrub(moved, true)).tables.technical_event_files!.rowsMatched).toBe(0);
    expect(objects.has(next!.key)).toBe(true);

    // Still in the rows as well: both are scrubbed, and nothing is lost.
    const compared = await chatWithEvents(secret);
    await worker({ mode: "compare", storage }).events();
    expect((await scrub(compared, false)).failures).toEqual([]);
    expect(JSON.stringify(await eventsOf(compared))).not.toContain(TOKEN);
    expect(await worker({ mode: "move", storage }).events()).toMatchObject({
      differentRows: 0,
      movedRows: 3,
    });
  }, 180_000);

  test("a secret scrub waits for a file that is being linked", async () => {
    const chat = await chatWithEvents([
      ["agent.model.request", { phase: "first_byte", model: `token ${TOKEN}` }],
    ]);
    const { storage } = memoryStorage();
    await worker({ mode: "compare", storage }).events();
    // Back to just before the link: the file is written and read back.
    const [file] = await shared.admin<{ id: string; bytes: number; sha256: string }[]>`
      select id::text as id, bytes::float8 as bytes, sha256 from session_event_files
      where session_id = ${chat.sessionId}`;
    const [stored] = await shared.admin<{ through: number }[]>`
      select stored_through as through from session_event_storage
      where session_id = ${chat.sessionId}`;
    await direct(async (sql) => {
      await sql`update session_event_files set compared_at = null, bytes = null, sha256 = null
        where session_id = ${chat.sessionId}`;
      await sql`update session_event_storage set stored_through = 0
        where session_id = ${chat.sessionId}`;
    });
    const due = (await eventsOf(chat))
      .filter((event) => isTechnical(event.type))
      .map((event) => ({ place: event.sequence, storedBytes: 1 }));
    let scrubbed: ReturnType<ReturnType<typeof scrubIn>> | undefined;
    async function* pages() {
      for await (const event of readSessionEventsToStore(client.db, chat, due)) yield [event];
      // Every row is compared; now the scrub changes the rows and lists the files.
      scrubbed = scrubIn(storage)(chat, false);
      const deadline = Date.now() + 30_000;
      while (JSON.stringify(await eventsOf(chat)).includes(TOKEN) && Date.now() < deadline) {
        await Bun.sleep(20);
      }
      await Bun.sleep(300);
    }
    await sessionEventFiles.link(
      client.db,
      chat,
      file!,
      { after: 0, through: stored!.through, rows: due.length },
      pages(),
    );
    const report = await scrubbed!;
    expect(report.failures).toEqual([]);
    expect(report.tables.technical_event_files).toMatchObject({ rowsChanged: 1 });
    expect((await scrubIn(storage)(chat, true)).tables.technical_event_files).toMatchObject({
      rowsMatched: 0,
    });
  }, 120_000);

  /** Every other table's row count, and the chat's own rows that an event can change. */
  async function everythingElse(chat: OldChat) {
    const counts = await shared.admin<{ name: string; rows: string }[]>`
      select format('%I.%I', schemaname, tablename) as name,
        (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from %I.%I',
          schemaname, tablename), false, true, '')))[1]::text as rows
      from pg_tables where schemaname in ('public', 'opengeni_private')
        and tablename <> 'session_events' order by 1`;
    const own = await shared.admin<{ row: string }[]>`
      select row_to_json(s)::text as row from sessions s where id = ${chat.sessionId}
      union all select row_to_json(t)::text from session_turns t where session_id = ${chat.sessionId}
      union all select row_to_json(w)::text from workspaces w where id = ${chat.workspaceId}
      union all select row_to_json(p)::text from session_event_storage p
        where session_id = ${chat.sessionId}`;
    return { counts: [...counts], own: [...own] };
  }

  const restore = (storage: object, chat: OldChat, apply: boolean, fileId?: string) =>
    Array.fromAsync(
      restoreTechnicalEvents(shared.admin, storage as never, {
        sessionId: chat.sessionId,
        apply,
        ...(fileId ? { fileId } : {}),
      }),
    );

  test("the restore puts every moved row back exactly as it was, and does nothing else", async () => {
    const chat = await chatWithEvents([
      ...ANSWER,
      ["agent.model.request", { phase: "completed", error: "\u0000 odd \ud83d\ude80", n: 1.5 }],
      [
        "agent.model.request",
        { phase: "completed", big: "x".repeat(20_000), nested: [{ a: null }] },
      ],
      ...ANSWER,
    ]);
    // What the writers fill in on a live chat, and times with microseconds.
    await direct(async (sql) => {
      await sql`update session_events e set
          client_event_id = 'client-' || sequence, producer_id = 'producer "1"',
          producer_seq = sequence, turn_generation = 1, turn_association = 'current',
          turn_attempt_id = (select id from session_turn_attempts a
            where a.workspace_id = e.workspace_id limit 1),
          occurred_at = occurred_at + interval '1.000001 seconds'
        where session_id = ${chat.sessionId} and sequence % 2 = 0`;
      await sql`update session_event_storage set check_after = now()`;
    });
    const rows = await eventsOf(chat);
    const attempts = rows.filter((event) => JSON.parse(event.row).turn_attempt_id !== null);
    expect(attempts.some((event) => isTechnical(event.type))).toBe(true);
    const codecs = rows.map((event) => JSON.parse(event.row).payload_codec_version);
    expect(codecs).toContain(1);

    const { storage } = memoryStorage();
    await worker({ mode: "compare", storage, scan: 9 }).events();
    const technical = rows.filter((event) => isTechnical(event.type));
    expect(await worker({ mode: "move", storage }).events()).toMatchObject({
      movedRows: technical.length,
      failedChats: 0,
    });
    const without = await eventsOf(chat);
    expect(without).toHaveLength(rows.length - technical.length);
    const others = await everythingElse(chat);

    const files = await filesOf(chat);
    expect(files.length).toBeGreaterThan(1);
    // Without `apply` it only reads.
    expect((await restore(storage, chat, false)).map((file) => file.restored)).toEqual(
      files.map(() => false),
    );
    expect(await eventsOf(chat)).toEqual(without);

    // One file, although a release has added and dropped columns since; then the rest.
    await shared.admin`alter table session_events add column added_later text not null default 'x'`;
    expect(await restore(storage, chat, true, files[1]!.id)).toMatchObject([
      { file: files[1]!.id, events: files[1]!.events, restored: true },
    ]);
    expect(
      await shared.admin`select count(*)::integer as n from session_events
      where session_id = ${chat.sessionId} and added_later <> 'x'`,
    ).toMatchObject([{ n: 0 }]);
    await shared.admin`alter table session_events drop column added_later`;
    expect((await restore(storage, chat, true)).map((file) => file.restored)).toEqual(
      files.slice(1).map(() => true),
    );
    expect(await eventsOf(chat)).toEqual(rows);
    expect(await restore(storage, chat, true)).toEqual([]);
    expect(await eventsOf(chat)).toEqual(rows);
    // No cursor, export, webhook, notification or usage row came of it.
    expect(await everythingElse(chat)).toEqual(others);

    // The files are compared ones again, so the rows can move once more.
    expect(await filesOf(chat)).toEqual(files.map((file) => ({ ...file, moved: false })));
    expect(await worker({ mode: "move", storage }).events()).toMatchObject({
      movedRows: technical.length,
      differentRows: 0,
    });
    expect(await eventsOf(chat)).toEqual(without);
  }, 180_000);

  test("a restore that can't give back exactly the same rows changes nothing", async () => {
    const chat = await chatWithEvents();
    const { objects, storage } = memoryStorage();
    await worker({ mode: "move", storage }).events();
    const without = await eventsOf(chat);
    const [file] = await filesOf(chat);
    const unchanged = async () => {
      expect(await eventsOf(chat)).toEqual(without);
      expect(await filesOf(chat)).toEqual([file!]);
    };
    const fails = async (why: string) => {
      const [result, ...more] = await restore(storage, chat, true);
      expect(more).toEqual([]);
      expect(result).toMatchObject({ file: file!.id, restored: false });
      expect(result!.error).toContain(why);
    };

    // Storage has lost the file, or gives back something else.
    const [key, object] = [...objects.entries()][0]!;
    objects.delete(key);
    await fails("");
    await unchanged();
    objects.set(key, Buffer.from("something else") as never);
    await fails("");
    await unchanged();
    objects.set(key, object);

    // One of its rows is in the database already.
    const first = await shared.admin<{ first: number }[]>`
      select first_sequence as first from session_event_files where id = ${file!.id}`;
    await direct(async (sql) => {
      await sql`insert into session_events (account_id, workspace_id, session_id, turn_id,
          sequence, type, payload)
        values (${chat.accountId}, ${chat.workspaceId}, ${chat.sessionId}, ${chat.turnId},
          ${first[0]!.first}, 'agent.model.request', '{}')`;
    });
    await fails("duplicate key");
    await direct(async (sql) => {
      await sql`delete from session_events where session_id = ${chat.sessionId}
        and sequence = ${first[0]!.first}`;
    });
    await unchanged();

    // Their turn is gone, which no foreign key would notice.
    await direct(async (sql) => {
      await sql`update session_turns set id = gen_random_uuid() where id = ${chat.turnId}`;
    });
    await fails("0 the same in the database");
    await unchanged();

    // The chat is archived.
    await direct(async (sql) => {
      await sql`update sessions set content_archive_state = 'archiving',
          content_archive_started_at = now(), content_archive = '{}'
        where id = ${chat.sessionId}`;
    });
    await expect(restore(storage, chat, true)).rejects.toThrow("is archived");
    await unchanged();
  }, 120_000);

  test("a restore goes on after a file that fails, and after columns came and went", async () => {
    const chat = await chatWithEvents([...ANSWER, ...ANSWER, ...ANSWER]);
    const rows = await eventsOf(chat);
    await shared.admin`alter table session_events add column gone_later text`;
    const { objects, storage } = memoryStorage();
    await worker({ mode: "move", storage, scan: 9 }).events();
    await shared.admin`alter table session_events drop column gone_later`;
    const files = await filesOf(chat);
    expect(files.length).toBeGreaterThan(2);

    const lost = files[1]!;
    const object = objects.get(lost.key)!;
    objects.delete(lost.key);
    const outcome = files.map((file) => ({ file: file.id, restored: file !== lost }));
    const done = await restore(storage, chat, true);
    expect(done).toMatchObject(outcome);
    expect(done.map((file) => file.error !== undefined)).toEqual(files.map((f) => f === lost));
    expect((await filesOf(chat)).map((file) => file.moved)).toEqual(files.map((f) => f === lost));
    objects.set(lost.key, object);
    expect(await restore(storage, chat, true)).toMatchObject([{ file: lost.id, restored: true }]);
    expect(await eventsOf(chat)).toEqual(rows);
  }, 120_000);

  test("a restore that would find nothing says why", async () => {
    const chat = await chatWithEvents();
    const { storage } = memoryStorage();
    await worker({ mode: "move", storage }).events();
    const nobody = crypto.randomUUID();
    await expect(restore(storage, { ...chat, sessionId: nobody }, false)).rejects.toThrow(
      `no chat ${nobody}`,
    );
    await expect(restore(storage, chat, false, nobody)).rejects.toThrow(`file ${nobody} isn't`);
    // Row security would hide every chat from this role.
    const runtime = postgres(shared.appUrl, { max: 1 });
    try {
      for (const apply of [false, true]) {
        const files = restoreTechnicalEvents(runtime, storage as never, {
          sessionId: chat.sessionId,
          apply,
        });
        await expect(Array.fromAsync(files)).rejects.toThrow("must be a superuser");
      }
    } finally {
      await runtime.end();
    }
  }, 120_000);
});
