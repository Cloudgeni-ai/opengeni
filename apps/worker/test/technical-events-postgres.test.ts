import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { runSessionSecretRedaction, secretRedactionMatcherForValue } from "@opengeni/core";
import {
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  deleteSessionTreeIfQuiescent,
  initializeSessionStartAtomically,
  linkSessionEventFile,
  listSessionEventPage,
  readSessionEventStorageGapEnd,
  readSessionEventsToStore,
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
import { createSessionArchiveActivities } from "../src/activities/session-archive";
import { createTechnicalEventActivities } from "../src/activities/technical-events";
import type { ActivityServices } from "../src/activities/types";

// docs/session-storage-lifecycle.md, "Old technical events".

const GRANT =
  "grant execute on function opengeni_private.list_session_event_file_work_v1(timestamptz, boolean, uuid[], integer) to opengeni_app";
const TOKEN = "ghp_Fk3Q9zLm2Xv8Rt5Wy1Pn7Bc4Hd6Js0KaQe";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("worker-technical-events");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  await grantDeferredRuntimeAccess(shared.admin);
  await shared.admin.unsafe(GRANT);
  client = createDb(shared.appUrl);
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

type Chat = {
  accountId: string;
  workspaceId: string;
  subjectId: string;
  sessionId: string;
  turnId: string;
};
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

/** A chat whose one turn left these events, all `agedDays` ago. */
async function chatWithEvents(events: [string, Payload][] = ANSWER, agedDays = 20): Promise<Chat> {
  const suffix = crypto.randomUUID();
  const grant = (
    await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: suffix,
      accountName: "Technical events",
      workspaceExternalSource: "test",
      workspaceExternalId: suffix,
      workspaceName: "Technical events",
      subjectId: `subject-${suffix}`,
    })
  ).workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "initial",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none" as const,
  });
  const scope = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
  };
  await initializeSessionStartAtomically(client.db, {
    ...scope,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
    sessionId: scope.sessionId,
    workflowId: `session-${scope.sessionId}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("turn was not claimed");
  const chat: Chat = { ...scope, subjectId: grant.subjectId, turnId: claimed.turn.id };
  await addEvents(chat, events);
  await applySessionTurnSettlement(client.db, chat.workspaceId, {
    sessionId: chat.sessionId,
    turnId: chat.turnId,
    triggerEventId: claimed.turn.triggerEventId,
    attemptId,
    turnStatus: "completed",
    sessionStatus: "idle",
    activeTurnId: null,
    events: [{ type: "turn.completed", payload: { output: "Done." } }],
  });
  await direct(async (sql) => {
    const age = `${agedDays} days`;
    await sql`update session_turns set created_at = created_at - ${age}::interval,
        updated_at = updated_at - ${age}::interval, finished_at = finished_at - ${age}::interval
      where session_id = ${chat.sessionId}`;
    await sql`update sessions set created_at = created_at - ${age}::interval,
        updated_at = updated_at - ${age}::interval where id = ${chat.sessionId}`;
    await sql`update session_events set created_at = created_at - ${age}::interval,
        occurred_at = occurred_at - ${age}::interval where session_id = ${chat.sessionId}`;
    await sql`update session_workflow_wake_outbox set delivered_revision = wake_revision
      where session_id = ${chat.sessionId}`;
  });
  return chat;
}

async function addEvents(chat: Chat, events: [string, Payload][]): Promise<void> {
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

/** Change rows as they would be after time has passed, without their triggers. */
async function direct(
  body: (sql: Parameters<Parameters<typeof shared.admin.begin>[1]>[0]) => Promise<void>,
) {
  await shared.admin.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    await body(sql);
  });
}

async function eventsOf(chat: Chat) {
  return [
    ...(await shared.admin<{ sequence: number; type: string; row: string }[]>`
      select sequence, type, row_to_json(e)::text as row from session_events e
      where session_id = ${chat.sessionId} order by sequence`),
  ];
}

const typesOf = async (chat: Chat) => (await eventsOf(chat)).map((event) => event.type);

const isTechnical = (type: string) =>
  ["agent.model.request", "agent.message.delta"].includes(type) ||
  /^turn\.startup\.phase\.(started|completed)$/u.test(type);

async function filesOf(chat: Chat) {
  return [
    ...(await shared.admin<
      { id: string; key: string; compared: boolean; moved: boolean; events: number }[]
    >`select id::text as id, object_key as key, compared_at is not null as compared,
        moved_at is not null as moved, events
      from session_event_files where session_id = ${chat.sessionId} order by first_sequence`),
  ];
}

async function queuedObjects() {
  const rows = await shared.admin<{ key: string; due: boolean }[]>`
    select object_key as key, delete_after <= clock_timestamp() as due
    from opengeni_private.session_archive_object_deletions`;
  return new Map(rows.map((row) => [row.key, row.due]));
}

function memoryStorage() {
  const objects = new Map<string, Uint8Array>();
  const versionOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const storage = {
    backend: "s3-compatible" as const,
    async putObjectStream(input: { key: string; chunks: AsyncIterable<Uint8Array> }) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of input.chunks) chunks.push(chunk);
      objects.set(input.key, Buffer.concat(chunks));
    },
    async headObject(key: string) {
      const bytes = objects.get(key);
      return bytes ? { ContentLength: bytes.length, VersionToken: versionOf(bytes) } : null;
    },
    async getObjectRange(input: { key: string; start: number; endInclusive: number }) {
      const bytes = objects.get(input.key);
      if (!bytes) return null;
      return {
        bytes: bytes.subarray(input.start, input.endInclusive + 1),
        versionToken: versionOf(bytes),
      };
    },
    async deleteObject(key: string) {
      objects.delete(key);
    },
  };
  return { objects, storage };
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
      minEventsPerFile: input.min ?? 1,
      ...(input.scan ? { scan: input.scan } : {}),
      ...(input.now ? { now: input.now } : {}),
    }).storeTechnicalEvents,
    archive: createSessionArchiveActivities(services),
  };
}

const scrubIn = (storage: object) => (chat: Chat, dryRun: boolean) =>
  runSessionSecretRedaction(
    client.db,
    { accountId: chat.accountId, workspaceId: chat.workspaceId },
    {
      sessionIds: [chat.sessionId],
      matchers: [secretRedactionMatcherForValue(TOKEN, "secret:test/token")!],
      dryRun,
      storage: storage as unknown as ObjectStorage,
    },
  );

describe("old technical events of live chats", () => {
  test("compare writes and checks the files, and every row stays", async () => {
    const chat = await chatWithEvents([...ANSWER, ...ANSWER]);
    const before = await eventsOf(chat);
    const { objects, storage } = memoryStorage();
    const { events } = worker({ mode: "compare", storage, scan: 7 });
    expect(await events()).toMatchObject({
      chats: 1,
      comparedEvents: before.filter((event) => isTechnical(event.type)).length,
      differentEvents: 0,
      movedEvents: 0,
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
      movedEvents: TECHNICAL_IN_ANSWER,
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
    expect(await worker({ mode: "move", storage }).events()).toMatchObject({ movedEvents: 0 });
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
    expect(await worker({ mode: "move", storage }).events()).toMatchObject({ movedEvents: 1 });
    const left = await typesOf(chat);
    expect(left.filter((type) => type === "agent.message.delta")).toHaveLength(2);
    expect(left).toContain("turn.startup.phase.failed");
    expect(left.filter((type) => type === "agent.model.request")).toHaveLength(2);
  }, 120_000);

  test("off, a recent event and a turn that has not ended stop the walk", async () => {
    const { objects, storage } = memoryStorage();
    const old = await chatWithEvents();
    expect(await worker({ mode: "off", storage }).events()).toMatchObject({ comparedFiles: 0 });
    await direct(async (sql) => void (await sql`delete from sessions where id = ${old.sessionId}`));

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
      movedEvents: TECHNICAL_IN_ANSWER,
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
    expect(await events()).toMatchObject({ movedFiles: 1, movedEvents: 2 * TECHNICAL_IN_ANSWER });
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
      differentEvents: 1,
      movedFiles: files.length,
      movedEvents: 2 * TECHNICAL_IN_ANSWER,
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
      movedEvents: 0,
    });
    expect(await filesOf(chat)).toEqual([]);
    const lost = memoryStorage();
    expect(await worker({ mode: "compare", storage: lost.storage }).events()).toMatchObject({
      comparedFiles: 1,
    });
    lost.objects.clear();
    expect(await worker({ mode: "move", storage: lost.storage }).events()).toMatchObject({
      failedChats: 1,
      movedEvents: 0,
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
      movedEvents: TECHNICAL_IN_ANSWER,
      differentEvents: 0,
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
    expect(await events()).toMatchObject({ movedEvents: 0, failedChats: 0 });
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
      differentEvents: 0,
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
    const [old] = await filesOf(moved);
    expect((await scrub(moved, true)).tables.technical_event_files).toEqual({
      rowsMatched: 2,
      rowsChanged: 0,
      matches: 2,
    });
    const applied = await scrub(moved, false);
    expect(applied.failures).toEqual([]);
    expect(applied.tables.technical_event_files).toMatchObject({ rowsChanged: 2 });
    const [next] = await filesOf(moved);
    expect((await queuedObjects()).get(old!.key)).toBe(true);
    expect((await scrub(moved, true)).tables.technical_event_files!.rowsMatched).toBe(0);
    expect(objects.has(next!.key)).toBe(true);

    // Still in the rows as well: both are scrubbed, and nothing is lost.
    const compared = await chatWithEvents(secret);
    await worker({ mode: "compare", storage }).events();
    expect((await scrub(compared, false)).failures).toEqual([]);
    expect(JSON.stringify(await eventsOf(compared))).not.toContain(TOKEN);
    expect(await worker({ mode: "move", storage }).events()).toMatchObject({
      differentEvents: 0,
      movedEvents: 3,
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
      .map((event) => ({ sequence: event.sequence, storedBytes: 1 }));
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
    await linkSessionEventFile(
      client.db,
      chat,
      file!,
      { after: 0, through: stored!.through, events: due.length },
      pages(),
    );
    const report = await scrubbed!;
    expect(report.failures).toEqual([]);
    expect(report.tables.technical_event_files).toMatchObject({ rowsChanged: 1 });
    expect((await scrubIn(storage)(chat, true)).tables.technical_event_files).toMatchObject({
      rowsMatched: 0,
    });
  }, 120_000);
});
