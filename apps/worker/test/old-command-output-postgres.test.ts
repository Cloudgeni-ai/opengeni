import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SANDBOX_TERMINAL_HISTORY_ROWS } from "@opengeni/contracts";
import { secretRedactionMatcherForValue, storedCommandOutputReader } from "@opengeni/core";
import { createDb, listSessionEventPage, toPostgresLosslessJson } from "@opengeni/db";
import { readSessionBackgroundCommandOutput } from "@opengeni/db/session-background-commands";
import {
  acquireSharedTestDatabase,
  grantDeferredRuntimeAccess,
  type SharedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { createOldCommandOutputActivities } from "../src/activities/old-command-output";
import type { ActivityServices } from "../src/activities/types";
import { restoreTechnicalEvents } from "../../../scripts/operator/restore-technical-events";
import { memoryStorage, type OldChat, oldChats } from "./old-chats";

// docs/session-storage-lifecycle.md, "Old command output".

const TOKEN = "ghp_Fk3Q9zLm2Xv8Rt5Wy1Pn7Bc4Hd6Js0KaQe";
/** The terminal's page, and one row that says there are more. */
const KEPT = SANDBOX_TERMINAL_HISTORY_ROWS + 1;

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
let old: ReturnType<typeof oldChats>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("worker-old-command-output");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  await grantDeferredRuntimeAccess(shared.admin);
  await shared.admin.unsafe(
    "grant execute on function opengeni_private.list_session_command_output_file_work_v1(timestamptz, boolean, uuid[], integer) to opengeni_app",
  );
  client = createDb(shared.appUrl);
  old = oldChats(shared, client);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

beforeEach(async () => await old.clear());

async function addCommand(chat: OldChat, state: "running" | "exited" | "lost" = "exited") {
  const id = crypto.randomUUID();
  await old.direct(async (sql) => {
    await sql`insert into session_background_commands ${sql({
      id,
      account_id: chat.accountId,
      workspace_id: chat.workspaceId,
      session_id: chat.sessionId,
      provider: "connected_machine",
      state: "running",
      control_workspace_id: chat.workspaceId,
      enrollment_id: crypto.randomUUID(),
      connection_instance_id: "launch",
      op_id: id,
    })}`;
    if (state !== "running") {
      await sql`update session_background_commands set state = ${state},
          exit_code = ${state === "exited" ? 0 : null}, completion_observed_at = now(),
          settled_at = now() where id = ${id}`;
    }
  });
  return id;
}

type Piece = { commandId: string; chunk: string; stream?: string; type?: string };

/** As the output writer stores it, each piece encoded as every payload is. */
async function addOutput(chat: OldChat, pieces: Piece[]): Promise<void> {
  const rows = pieces.map(({ commandId, chunk, stream = "stdout", type }) => ({
    type: type ?? "sandbox.command.output.delta",
    payload: toPostgresLosslessJson({ commandId, stream, streamFidelity: "separate", chunk }),
    client: `command-output:${commandId}:${crypto.randomUUID()}:${stream}:0`,
  }));
  await old.direct(async (sql) => {
    await sql`insert into session_events (account_id, workspace_id, session_id, sequence, type,
        payload, payload_codec_version, client_event_id, created_at, occurred_at)
      select ${chat.accountId}, ${chat.workspaceId}, ${chat.sessionId},
        (select max(sequence) from session_events where session_id = ${chat.sessionId}) + e.n,
        e.event ->> 'type', e.event -> 'payload', 1, e.event ->> 'client',
        now() - interval '20 days', now() - interval '20 days'
      from jsonb_array_elements(${sql.json(rows as never)}::jsonb) with ordinality as e(event, n)
      order by e.n`;
    await sql`update session_event_cursors set last_sequence =
        (select max(sequence) from session_events where session_id = ${chat.sessionId})
      where session_id = ${chat.sessionId}`;
  });
}

const filler = (commandId: string, count: number, name = "line"): Piece[] =>
  Array.from({ length: count }, (_, n) => ({ commandId, chunk: `${name} ${n}\n` }));

async function outputOf(chat: OldChat) {
  return [
    ...(await shared.admin<{ sequence: number; row: string }[]>`
      select sequence, row_to_json(e)::text as row from session_events e
      where session_id = ${chat.sessionId} and type = 'sandbox.command.output.delta'
      order by sequence`),
  ];
}

async function filesOf(chat: OldChat) {
  return [
    ...(await shared.admin<
      { id: string; key: string; moved: boolean; events: number; first: number; last: number }[]
    >`
      select id::text as id, object_key as key, moved_at is not null as moved, events,
        first_sequence as first, last_sequence as last
      from session_command_output_files where session_id = ${chat.sessionId}
      order by first_sequence`),
  ];
}

function pass(mode: "off" | "compare" | "move", storage: object, scan = 170) {
  const services = async () =>
    ({
      db: client.db,
      objectStorage: storage,
      observability: { info: () => undefined, warn: () => undefined },
      settings: testSettings({ commandOutputStorage: mode }),
    }) as unknown as ActivityServices;
  return createOldCommandOutputActivities(services, {
    minRowsPerFile: 1,
    scan,
  }).storeOldCommandOutput();
}

const read = (
  chat: OldChat,
  commandId: string,
  storage: object | null,
  options: { cursor?: string; maxOutputBytes?: number; headAndTail?: boolean } = {},
) =>
  readSessionBackgroundCommandOutput(client.db, {
    accountId: chat.accountId,
    workspaceId: chat.workspaceId,
    sessionId: chat.sessionId,
    commandId,
    ...options,
    readStored: storedCommandOutputReader(storage as never),
  });

/** What an agent can get of a command: from the start, in pages, and from any cursor. */
async function everyRead(chat: OldChat, commandId: string, storage: object | null) {
  const reads: unknown[] = [];
  for (const maxOutputBytes of [4, 200, 3_000, 16_384, 65_536]) {
    reads.push(await read(chat, commandId, storage, { headAndTail: true, maxOutputBytes }));
  }
  const cursors: string[] = [];
  for (let cursor: string | undefined; ;) {
    const page = await read(chat, commandId, storage, {
      ...(cursor ? { cursor } : {}),
      maxOutputBytes: 1_000,
    });
    reads.push(page);
    cursor = page.nextCursor;
    cursors.push(cursor);
    if (!page.hasMore) break;
  }
  for (const cursor of cursors.filter((_, n) => n % 3 === 0)) {
    reads.push(await read(chat, commandId, storage, { cursor, headAndTail: true }));
  }
  return reads;
}

/** The read of the web terminal (packages/react/src/hooks/use-sandbox-terminal.ts). */
const terminalPage = (chat: OldChat) =>
  listSessionEventPage(client.db, chat.workspaceId, chat.sessionId, {
    includeTypes: ["terminal.pty.output.delta", "sandbox.command.output.delta"],
    direction: "before",
    mode: "forensic",
    payloadMode: "full",
    limit: SANDBOX_TERMINAL_HISTORY_ROWS,
  });

/** Two commands that printed at the same time, and a third one after them. */
async function busyChat() {
  const chat = await old.agedChat(async () => undefined);
  const [first, second, third] = [
    await addCommand(chat),
    await addCommand(chat, "lost"),
    await addCommand(chat),
  ];
  await addOutput(chat, [
    { commandId: first!, chunk: "start \u0000 \ud83d\ude80 \u2028 ø\n" },
    { commandId: first!, chunk: "error\n", stream: "stderr" },
    { commandId: first!, chunk: "x".repeat(16_384) },
    ...filler(second!, 1, "only"),
    ...Array.from({ length: 700 }, (_, n) => filler(n % 3 ? first! : second!, 1, `n${n}`)).flat(),
    ...filler(third!, 700),
    { commandId: first!, chunk: "the end \ud83d\ude80\n" },
  ]);
  return { chat, commands: [first!, second!, third!] };
}

describe("old command output of live chats", () => {
  test("command reads and the terminal show the same before and after the move", async () => {
    const { chat, commands } = await busyChat();
    const rows = await outputOf(chat);
    const { objects, storage } = memoryStorage();
    const before = [];
    for (const id of commands) before.push(await everyRead(chat, id, null));
    const terminal = await terminalPage(chat);
    expect(terminal.events).toHaveLength(SANDBOX_TERMINAL_HISTORY_ROWS);
    expect(terminal.hasMore).toBe(true);

    expect(await pass("compare", storage)).toMatchObject({
      comparedRows: rows.length - KEPT,
      movedRows: 0,
      differentRows: 0,
    });
    expect(await outputOf(chat)).toEqual(rows);
    expect(await pass("move", storage)).toMatchObject({
      movedRows: rows.length - KEPT,
      differentRows: 0,
      failedChats: 0,
    });
    // The first command now begins in files and ends in the database.
    expect(await outputOf(chat)).toEqual(rows.slice(-KEPT));
    expect((await filesOf(chat)).length).toBeGreaterThan(2);
    expect(objects.size).toBe((await filesOf(chat)).length);

    for (const [n, id] of commands.entries()) {
      expect(await everyRead(chat, id, storage)).toEqual(before[n]!);
    }
    expect(await terminalPage(chat)).toEqual(terminal);
    // The next page back is where moved rows are missing, and only there.
    const older = await listSessionEventPage(client.db, chat.workspaceId, chat.sessionId, {
      includeTypes: ["sandbox.command.output.delta"],
      direction: "before",
      before: terminal.events[0]!.sequence,
      mode: "forensic",
      limit: 1_000,
    });
    expect(older.events.map((event) => event.sequence)).toEqual([rows.at(-KEPT)!.sequence]);

    // A file that moved between others that didn't is still read in its place.
    const files = await filesOf(chat);
    await Array.fromAsync(
      restoreTechnicalEvents(shared.admin, storage as never, {
        sessionId: chat.sessionId,
        fileId: files[1]!.id,
        commandOutput: true,
        apply: true,
      }),
    );
    for (const [n, id] of commands.entries()) {
      expect(await everyRead(chat, id, storage)).toEqual(before[n]!);
    }
  }, 240_000);

  test("a read misses nothing when a file stored again spans those after it", async () => {
    const { chat, commands } = await busyChat();
    const { storage } = memoryStorage();
    await pass("move", storage);
    await addOutput(chat, filler(commands[0]!, 600, "more"));
    const rows = await outputOf(chat);
    const before = [];
    for (const id of commands) before.push(await everyRead(chat, id, storage));
    const [first] = await filesOf(chat);
    await Array.fromAsync(
      restoreTechnicalEvents(shared.admin, storage as never, {
        sessionId: chat.sessionId,
        fileId: first!.id,
        commandOutput: true,
        apply: true,
      }),
    );
    // Its rows no longer match the file, so they are stored again, in one file
    // with rows from after the files that are still moved.
    await old.direct(async (sql) => {
      await sql`update session_events set occurred_at = occurred_at + interval '1 second'
        where session_id = ${chat.sessionId} and sequence = ${first!.first + 1}`;
    });
    expect(await pass("move", storage, 400)).toMatchObject({ differentRows: 1 });
    await pass("move", storage, 400);
    const files = await filesOf(chat);
    expect(files.every((file) => file.moved)).toBe(true);
    expect(files.some((file, n) => files.slice(n + 1).some((next) => next.last < file.last))).toBe(
      true,
    );
    expect((await outputOf(chat)).length).toBeLessThan(rows.length);
    for (const [n, id] of commands.entries()) {
      expect(await everyRead(chat, id, storage)).toEqual(before[n]!);
    }
  }, 240_000);

  test("large pieces go in several files, and a read fetches several at once", async () => {
    const chat = await old.agedChat(async () => undefined);
    const quiet = await addCommand(chat);
    const busy = await addCommand(chat);
    const piece = () =>
      Buffer.from(crypto.getRandomValues(new Uint8Array(12_000))).toString("base64");
    await addOutput(chat, [
      ...Array.from({ length: 1_000 }, (_, n) =>
        n % 50 ? { commandId: busy, chunk: piece() } : { commandId: quiet, chunk: `${n}\n` },
      ),
      ...filler(busy, KEPT),
    ]);
    const before = await read(chat, quiet, null, { headAndTail: true });
    const { storage } = memoryStorage();
    expect(await pass("move", storage, 20_000)).toMatchObject({ movedRows: 1_000 });
    const files = await filesOf(chat);
    expect(files.length).toBeGreaterThan(10);
    expect(Math.max(...files.map((file) => file.events))).toBeLessThan(100);
    let now = 0;
    let most = 0;
    const slow = {
      ...storage,
      getObjectRange: async (...args: never[]) => {
        most = Math.max(most, ++now);
        await Bun.sleep(5);
        try {
          return await (storage.getObjectRange as (...all: never[]) => Promise<unknown>)(...args);
        } finally {
          now -= 1;
        }
      },
    };
    expect(await read(chat, quiet, slow, { headAndTail: true })).toEqual(before);
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(8);
  }, 180_000);

  test("a read fails rather than leave out what storage can't give", async () => {
    const { chat, commands } = await busyChat();
    const { objects, storage } = memoryStorage();
    await pass("move", storage);
    await old.direct(async (sql) => {
      await sql`update session_background_commands set completion_observed_at = null
        where session_id = ${chat.sessionId}`;
    });
    const why = (id: string) =>
      `The older output of command ${id} can't be read right now. It isn't lost; try the same read again in a few minutes.`;
    const down = {
      ...storage,
      headObject: async () => {
        throw new Error("down");
      },
      getObjectRange: async () => {
        throw new Error("down");
      },
    };
    for (const broken of [null, down, memoryStorage().storage]) {
      await expect(read(chat, commands[0]!, broken, { headAndTail: true })).rejects.toThrow(
        why(commands[0]!),
      );
      await expect(read(chat, commands[1]!, broken)).rejects.toThrow(why(commands[1]!));
      // Nothing of this command has moved from where the read begins.
      const last = (await outputOf(chat)).at(-1)!.sequence;
      const cursor = `${commands[0]}:${last}:0`;
      expect((await read(chat, commands[0]!, broken, { cursor })).chunks).toHaveLength(1);
      expect((await read(chat, commands[2]!, broken, { headAndTail: true })).terminal).toBe(true);
    }
    // The agent hasn't seen the end of the one that failed.
    const [second] = await shared.admin`select completion_observed_at as seen
      from session_background_commands where id = ${commands[1]!}`;
    expect(second!.seen).toBeNull();
    expect(objects.size).toBeGreaterThan(0);
    expect((await read(chat, commands[1]!, storage)).chunks.length).toBeGreaterThan(0);
  }, 180_000);

  test("what is new, still running or without its command stays", async () => {
    const { storage } = memoryStorage();
    const small = await old.agedChat(async () => undefined);
    await addOutput(small, filler(await addCommand(small), KEPT));

    const running = await old.agedChat(async () => undefined);
    const ended = await addCommand(running);
    const server = await addCommand(running, "running");
    await addOutput(running, [
      ...filler(ended, 5),
      ...filler(server, 1),
      ...filler(ended, KEPT + 5),
    ]);

    const unknown = await old.agedChat(async () => undefined);
    await addOutput(unknown, [
      ...filler(crypto.randomUUID(), 5),
      ...filler(await addCommand(unknown), KEPT + 2),
    ]);

    const young = await old.agedChat(async () => undefined);
    await addOutput(young, filler(await addCommand(young), KEPT + 5));
    await old.direct(async (sql) => {
      await sql`update session_events set created_at = now() - interval '13 days'
        where session_id = ${young.sessionId}`;
    });
    expect(await pass("off", storage)).toMatchObject({ comparedFiles: 0 });
    expect(await pass("move", storage)).toMatchObject({ movedRows: 5 + 2, failedChats: 0 });
    expect(await outputOf(small)).toHaveLength(KEPT);
    expect(await outputOf(running)).toHaveLength(KEPT + 6);
    expect(await outputOf(unknown)).toHaveLength(KEPT + 5);
    expect(await outputOf(young)).toHaveLength(KEPT + 5);
  }, 180_000);

  test("other rows of the terminal don't push command output out of it", async () => {
    const chat = await old.agedChat(async () => undefined);
    const command = await addCommand(chat);
    const pty = Array.from({ length: 300 }, () => ({
      commandId: command,
      chunk: "typed",
      type: "terminal.pty.output.delta",
    }));
    await addOutput(chat, [...filler(command, 900), ...pty, ...filler(command, 900)]);
    const terminal = await terminalPage(chat);
    const { storage } = memoryStorage();
    expect(await pass("move", storage)).toMatchObject({ movedRows: 1_800 - KEPT });
    expect(await terminalPage(chat)).toEqual(terminal);
  }, 120_000);

  test("a restore puts the rows back exactly as they were", async () => {
    const { chat, commands } = await busyChat();
    const rows = await outputOf(chat);
    const { storage } = memoryStorage();
    const before = await everyRead(chat, commands[0]!, null);
    await pass("move", storage);
    const restored = await Array.fromAsync(
      restoreTechnicalEvents(shared.admin, storage as never, {
        sessionId: chat.sessionId,
        commandOutput: true,
        apply: true,
      }),
    );
    expect(restored.every((file) => file.restored)).toBe(true);
    expect(await outputOf(chat)).toEqual(rows);
    expect(
      await shared.admin`select 1 from session_command_output_spans
      where session_id = ${chat.sessionId}`,
    ).toHaveLength(0);
    // Without storage: nothing is read from the files any more.
    expect(await everyRead(chat, commands[0]!, null)).toEqual(before);
    expect(await pass("move", storage)).toMatchObject({ movedRows: rows.length - KEPT });
    expect(await everyRead(chat, commands[0]!, storage)).toEqual(before);
  }, 240_000);

  test("a secret is scrubbed from the files, and a deleted chat's are queued", async () => {
    const chat = await old.agedChat(async () => undefined);
    const command = await addCommand(chat);
    await addOutput(chat, [
      { commandId: command, chunk: `token ${TOKEN}\n` },
      ...filler(command, KEPT),
    ]);
    const { storage } = memoryStorage();
    await pass("move", storage);
    const [file] = await filesOf(chat);
    const matcher = secretRedactionMatcherForValue(TOKEN, "secret:test/token");
    const report = await old.scrub(storage, matcher, chat, false);
    expect(report.failures).toEqual([]);
    expect(report.tables.command_output_files).toMatchObject({ rowsMatched: 1, rowsChanged: 1 });
    const page = await read(chat, command, storage, { maxOutputBytes: 100 });
    expect(page.chunks[0]!.chunk).toStartWith("token ");
    expect(JSON.stringify(page)).not.toContain(TOKEN);
    const scrubbed = await filesOf(chat);
    expect((await old.queuedObjects()).get(file!.key)).toBe(true);

    await old.direct(async (sql) => {
      await sql`delete from session_background_commands where session_id = ${chat.sessionId}`;
    });
    await shared.admin`delete from workspaces`;
    expect((await old.queuedObjects()).get(scrubbed[0]!.key)).toBe(true);
    expect(await shared.admin`select 1 from session_command_output_spans`).toHaveLength(0);
  }, 120_000);
});
