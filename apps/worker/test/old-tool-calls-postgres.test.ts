import { zstdDecompressSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { secretRedactionMatcherForValue, withStoredToolCalls } from "@opengeni/core";
import {
  createDb,
  deleteSessionTreeIfQuiescent,
  getSessionEvent,
  listSessionEventPage,
  type ListSessionEventPageOptions,
  listSessionEvents,
  StoredToolCallsNeededError,
  toPostgresLosslessJson,
  unarchiveSession,
} from "@opengeni/db";
import { listSessionEventSlices } from "@opengeni/db/session-event-slices";
import type { ObjectStorage } from "@opengeni/storage";
import {
  acquireSharedTestDatabase,
  grantDeferredRuntimeAccess,
  type SharedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { createOldToolCallActivities } from "../src/activities/old-tool-calls";
import { createSessionArchiveActivities } from "../src/activities/session-archive";
import type { ActivityServices } from "../src/activities/types";
import { memoryStorage, type OldChat, oldChats } from "./old-chats";

// docs/session-storage-lifecycle.md, "Old tool calls".

const TOKEN = "ghp_Fk3Q9zLm2Xv8Rt5Wy1Pn7Bc4Hd6Js0KaQe";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
let old: ReturnType<typeof oldChats>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("worker-old-tool-calls");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  await grantDeferredRuntimeAccess(shared.admin);
  await shared.admin.unsafe(
    "grant execute on function opengeni_private.list_session_tool_call_file_work_v1(timestamptz, boolean, uuid[], integer) to opengeni_app",
  );
  client = createDb(shared.appUrl);
  old = oldChats(shared, client);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

beforeEach(() => old.clear());

type Payload = Record<string, unknown>;
type Call = ["agent.toolCall.created" | "agent.toolCall.output", Payload];

/** Text that PostgreSQL can't compress away. */
const long = (seed: string, parts = 400) =>
  `${seed} ${Array.from({ length: parts }, () => crypto.randomUUID()).join("")}`;
const created = (id: string, name: string, args: unknown, more: Payload = {}): Call => [
  "agent.toolCall.created",
  { id, name, arguments: args, ...more },
];
const output = (id: string, value: unknown, more: Payload = {}): Call => [
  "agent.toolCall.output",
  { id, output: value, ...more },
];

/** Too wide to preview in its own shape. */
const wide = () =>
  Object.fromEntries(Array.from({ length: 60 }, (_, n) => [`k${n}`, long("w", 12)]));

/** The calls that leave their rows. */
const large = (): Call[] => [
  created("c1", "exec_command", long('{"cmd":"'), { raw: { type: "function_call" } }),
  output("c1", long("text result")),
  created("c2", "tool_invoke", JSON.stringify({ name: "files__write", text: long("arg") })),
  output("c2", { content: [{ type: "text", text: long("structured") }], isError: true }),
  created("c3", "write", { id: "w1", name: "a.txt", body: long("object") }),
  output("c3", wide()),
];
/** Those that stay whole. */
const kept = (): Call[] => [
  created("s1", "read", "{}"),
  output("s1", "small"),
  created("s2", "x__sandbox_file_publish", long("presented")),
  output("s2", long("\u0000 encoded")),
  output("s3", wide(), { recovery: "its preview is text alone" }),
];

async function addCalls(chat: OldChat, calls: Call[]): Promise<void> {
  const list = calls.map(([type, payload]) => ({
    type,
    payload: toPostgresLosslessJson(payload),
    codec: 1,
  }));
  await shared.admin`insert into session_events
      (account_id, workspace_id, session_id, turn_id, sequence, type, payload,
        payload_codec_version)
    select ${chat.accountId}, ${chat.workspaceId}, ${chat.sessionId}, ${chat.turnId},
      (select max(sequence) from session_events where session_id = ${chat.sessionId}) + e.n,
      e.event ->> 'type', e.event -> 'payload', (e.event ->> 'codec')::integer
    from jsonb_array_elements(${shared.admin.json(list as never)}::jsonb) with ordinality as e(event, n)
    order by e.n`;
}

const chatWith = (calls = [...large(), ...kept()], agedDays?: number) =>
  old.agedChat((chat) => addCalls(chat, calls), agedDays);

type Row = {
  id: string;
  sequence: number;
  type: string;
  tool: string | null;
  call: string | null;
  codec: number | null;
  payload: string;
  row: string;
  file: string | null;
};
async function rowsOf(chat: OldChat): Promise<Row[]> {
  return [
    ...(await shared.admin<Row[]>`
      select id::text as id, sequence, type, tool_name as tool, tool_call_id as call,
        payload_codec_version as codec, payload::text as payload, row_to_json(e)::text as row,
        payload -> 'opengeniStoredPayload' ->> 'fileId' as file
      from session_events e where session_id = ${chat.sessionId} order by sequence`),
  ];
}
const contents = async (chat: OldChat) => (await rowsOf(chat)).map(({ row }) => row);
const shortened = async (chat: OldChat) => (await rowsOf(chat)).filter((row) => row.file);

const filesOf = async (chat: OldChat) => [
  ...(await shared.admin<
    { id: string; key: string; moved: boolean; back: boolean; calls: number; chars: number }[]
  >`select id::text as id, object_key as key, moved_at is not null as moved,
      put_back_at is not null as back, calls, call_chars::float8 as chars
    from session_tool_call_files where session_id = ${chat.sessionId} order by first_sequence`),
];

function worker(mode: "off" | "compare" | "move", storage?: object, scan?: number) {
  const services = async () =>
    ({
      db: client.db,
      bus: { publish: async () => undefined },
      objectStorage: storage,
      observability: { info: () => undefined, warn: () => undefined },
      settings: testSettings({
        toolCallStorage: mode,
        sessionArchiveEnabled: true,
        sessionArchiveIdleDays: 30,
      }),
    }) as unknown as ActivityServices;
  return {
    pass: createOldToolCallActivities(services, { minRowsPerFile: 1, ...(scan ? { scan } : {}) })
      .storeOldToolCalls,
    archive: createSessionArchiveActivities(services),
  };
}

const page = (chat: OldChat, options: ListSessionEventPageOptions = {}) =>
  listSessionEventPage(client.db, chat.workspaceId, chat.sessionId, {
    limit: 200,
    maxBytes: 32 * 1024 * 1024,
    ...options,
  });

function reader(storage: object | null, mode: "compare" | "move" = "move") {
  const counted: { name: string; reader: unknown; content: unknown; amount: number }[] = [];
  const deps = {
    db: client.db,
    objectStorage: storage as ObjectStorage | null,
    settings: testSettings({ toolCallStorage: mode }),
    observability: {
      warn: () => undefined,
      incrementCounter: (metric: {
        name: string;
        labels?: Record<string, unknown>;
        amount?: number;
      }) =>
        void counted.push({
          name: metric.name,
          reader: metric.labels?.reader,
          content: metric.labels?.content,
          amount: metric.amount ?? 1,
        }),
    },
  };
  return {
    counted,
    read: (chat: OldChat, options?: ListSessionEventPageOptions) =>
      withStoredToolCalls(deps, "events_page", chat, () => page(chat, options)),
    /** Calls and characters by content. */
    counts: () => {
      const total: Record<string, [calls: number, chars: number]> = {};
      for (const { name, content, amount } of counted) {
        (total[String(content)] ??= [0, 0])[name.includes("chars") ? 1 : 0] += amount;
      }
      return total;
    },
    agentRead: (chat: OldChat) =>
      withStoredToolCalls(deps, "agent_event_read", chat, () =>
        listSessionEventSlices(client.db, chat.workspaceId, chat.sessionId, {
          view: "tools",
          includeTypes: ["agent.toolCall.output"],
          includeOutput: true,
        }),
      ),
  };
}

const scrub = (storage: object, chat: OldChat, dryRun: boolean) =>
  old.scrub(storage, secretRedactionMatcherForValue(TOKEN, "secret:test/token"), chat, dryRun);

const LARGE = large().length;

describe("old tool calls", () => {
  test("compare writes and checks the files, and every row stays", async () => {
    const chat = await chatWith();
    const before = await contents(chat);
    const { objects, storage } = memoryStorage();
    const { pass } = worker("compare", storage, 6);
    expect(await pass()).toMatchObject({
      chats: 1,
      comparedRows: LARGE,
      differentRows: 0,
      movedRows: 0,
      failedChats: 0,
    });
    expect(await contents(chat)).toEqual(before);
    const files = await filesOf(chat);
    expect(files.length).toBeGreaterThan(1);
    expect(files.map((file) => file.key).sort()).toEqual([...objects.keys()].sort());
    expect(await pass()).toMatchObject({ chats: 0, comparedFiles: 0 });
  }, 120_000);

  test("off, no grant of storage, and what is not due", async () => {
    const { objects, storage } = memoryStorage();
    await chatWith(undefined, 13);
    const waiting = await chatWith();
    await old.direct(async (sql) => {
      await sql`update session_turns set status = 'waiting_capacity', finished_at = null
        where session_id = ${waiting.sessionId}`;
    });
    await chatWith(kept());
    expect(await worker("move", storage).pass()).toMatchObject({
      comparedFiles: 0,
      movedRows: 0,
      failedChats: 0,
    });
    expect(await worker("off", storage).pass()).toMatchObject({ comparedFiles: 0 });
    expect(objects.size).toBe(0);
  }, 240_000);

  test("move keeps the event, its identity and what a preview shows", async () => {
    const chat = await chatWith();
    const before = await rowsOf(chat);
    const previews = (await page(chat, { toolOutputPreview: true })).events;
    const { storage } = memoryStorage();
    expect(await worker("move", storage).pass()).toMatchObject({
      movedRows: LARGE,
      differentRows: 0,
      failedChats: 0,
    });
    const after = await rowsOf(chat);
    const identity = ({ id, sequence, type, tool, call, codec }: Row) => [
      id,
      sequence,
      type,
      tool,
      call,
      codec,
    ];
    expect(after.map(identity)).toEqual(before.map(identity));
    expect(after.filter((row) => !row.file).map((row) => row.row)).toEqual(
      before.filter((_, index) => !after[index]!.file).map((row) => row.row),
    );
    const moved = after.filter((row) => row.file);
    expect(moved.map((row) => row.call)).toEqual(["c1", "c1", "c2", "c2", "c3", "c3"]);
    expect(moved.filter((row) => row.tool).map((row) => JSON.parse(row.payload).arguments)).toEqual(
      [undefined, '{"name": "files__write"}', { id: "w1", name: "a.txt" }],
    );
    // Results alone, as previews, need nothing from storage and are what they were.
    const outputs = await page(chat, {
      toolOutputPreview: true,
      includeTypes: ["agent.toolCall.output"],
    });
    expect(outputs.events).toEqual(
      previews.filter((event) => event.type === "agent.toolCall.output"),
    );
    expect(outputs.fullPayloadsExact).toBe(false);
    expect(await shortened(chat)).toHaveLength(LARGE);
  }, 120_000);

  test("older rows without a name and call ID move, and get those of their payload", async () => {
    const chat = await chatWith([
      ...large(),
      ["agent.toolCall.created", { callId: "a", call_id: "b", id: "c", arguments: long("x") }],
      ["agent.toolCall.output", { call_id: "b", id: "c", name: "read", output: long("x") }],
    ]);
    const calls = async () => (await rowsOf(chat)).filter((row) => /toolCall/.test(row.type));
    const identity = (rows: Row[]) => rows.map((row) => [row.tool, row.call]);
    const before = await calls();
    expect(identity(before).slice(-2)).toEqual([
      [null, "a"],
      [null, "b"],
    ]);
    await old.direct(async (sql) => {
      await sql`update session_events set tool_name = null, tool_call_id = null
        where session_id = ${chat.sessionId}`;
    });
    const { storage } = memoryStorage();
    expect(await worker("move", storage).pass()).toMatchObject({
      movedRows: LARGE + 2,
      differentRows: 0,
      failedChats: 0,
    });
    expect(identity(await calls())).toEqual(identity(before));
    await reader(storage).read(chat);
    expect(await calls()).toEqual(before);
  }, 120_000);

  test("older calls without a name that the conversation shows stay whole", async () => {
    const shown = [
      "x__sandbox_file_publish",
      "generate_image",
      "opengeni__knowledge_save",
      "opengeni__admin_action_call",
    ];
    const chat = await chatWith([
      ...large(),
      ...shown.map((name, n) => created(`p${n}`, name, long("shown"))),
    ]);
    const named = (name: string | null) =>
      old.direct(async (sql) => {
        await sql`update session_events set tool_name = ${name}
          where session_id = ${chat.sessionId} and payload ->> 'name' = any(${shown})`;
      });
    const { storage } = memoryStorage();
    // Files that were written with the shown calls in them, as before they were recognized.
    await named("other");
    expect(await worker("compare", storage).pass()).toMatchObject({
      comparedRows: LARGE + shown.length,
    });
    await named(null);
    const { pass } = worker("move", storage);
    const first = await pass();
    expect(first).toMatchObject({ movedRows: LARGE, failedChats: 0 });
    expect(first.differentRows).toBeGreaterThan(0);
    const rows = await rowsOf(chat);
    expect(rows.filter((row) => row.file)).toHaveLength(LARGE);
    expect(rows.filter((row) => row.payload.includes("shown") && row.file)).toEqual([]);
    await shared.admin`update session_tool_call_storage set check_after = now()`;
    expect(await pass()).toMatchObject({ differentRows: 0, movedRows: 0, failedChats: 0 });
  }, 120_000);

  test("a call whose ID would change keeps its file from moving", async () => {
    const chat = await chatWith();
    await old.direct(async (sql) => {
      await sql`update session_events set tool_call_id = 'other'
        where session_id = ${chat.sessionId} and tool_call_id = 'c1'
          and type = 'agent.toolCall.created'`;
    });
    const before = await contents(chat);
    const { storage } = memoryStorage();
    const { movedRows, differentRows } = await worker("move", storage).pass();
    expect(movedRows).toBe(0);
    expect(differentRows).toBeGreaterThan(0);
    expect(await contents(chat)).toEqual(before);
  }, 120_000);

  test("only a full read puts the content back; the event is then exactly what it was", async () => {
    const chat = await chatWith();
    const before = await contents(chat);
    const whole = (await page(chat)).events;
    const { objects, storage } = memoryStorage();
    await worker("move", storage).pass();
    const ids = new Map(whole.map((event) => [event.sequence, event.id]));
    const first = (await shortened(chat))[0]!;

    // Lists, searches and counts say that they are cut, and leave the rows as they are.
    for (const payloadMode of ["summary", "none"] as const) {
      const events = (await page(chat, { payloadMode })).events;
      expect(events.map((event) => event.id)).toEqual([...ids.values()]);
      for (const row of await shortened(chat)) {
        const event = events.find((candidate) => candidate.sequence === row.sequence)!;
        const original = JSON.parse(before[events.indexOf(event)]!) as { payload: unknown };
        const facts = (event.payload as { _monitoring: Payload })._monitoring;
        expect(facts.projectedPayloadBytes).toBeGreaterThan(4_096);
        expect(facts.projectedPayloadBytes as number).toBeGreaterThanOrEqual(
          Buffer.byteLength(JSON.stringify(original.payload)),
        );
        expect(payloadMode === "none" ? facts.payloadOmitted : facts.payloadTruncated).toBe(true);
        expect(JSON.stringify(event)).not.toContain("opengeniStoredPayload");
      }
    }
    await listSessionEventSlices(client.db, chat.workspaceId, chat.sessionId, {
      view: "tools",
      includeTypes: ["agent.toolCall.created", "agent.toolCall.output"],
    });
    expect(await shortened(chat)).toHaveLength(LARGE);

    // No full read gets the short version.
    await expect(page(chat)).rejects.toThrow(StoredToolCallsNeededError);
    await expect(listSessionEvents(client.db, chat.workspaceId, chat.sessionId, 0)).rejects.toThrow(
      StoredToolCallsNeededError,
    );
    await expect(getSessionEvent(client.db, chat.workspaceId, first.id)).rejects.toThrow(
      StoredToolCallsNeededError,
    );
    await expect(
      listSessionEventSlices(client.db, chat.workspaceId, chat.sessionId, {
        view: "tools",
        includeTypes: ["agent.toolCall.output"],
        includeOutput: true,
      }),
    ).rejects.toThrow(StoredToolCallsNeededError);

    const { counted, counts, read } = reader(storage);
    const result = await read(chat);
    expect(result.events).toEqual(whole);
    expect(result.fullPayloadsExact).toBe(true);
    expect(await contents(chat)).toEqual(before);
    expect(new Set(counted.map(({ name, reader: who }) => `${name} ${who}`))).toEqual(
      new Set([
        "opengeni_stored_tool_calls_read_total events_page",
        "opengeni_stored_tool_call_chars_read_total events_page",
      ]),
    );
    expect(counts()).toEqual({
      arguments: [3, expect.any(Number)],
      result: [3, expect.any(Number)],
    });

    // The copy stays, and rests as long as a new call before it is used again.
    expect(await filesOf(chat)).toMatchObject([{ moved: false, back: true }]);
    const { pass } = worker("move", storage);
    await shared.admin`update session_tool_call_storage set check_after = now()`;
    expect(await pass()).toMatchObject({ comparedFiles: 0, movedRows: 0 });
    await old.direct(async (sql) => {
      await sql`update session_tool_call_files set put_back_at = put_back_at - interval '15 days'`;
    });
    const keys = [...objects.keys()];
    expect(await pass()).toMatchObject({ comparedFiles: 0, movedRows: LARGE, differentRows: 0 });
    expect([...objects.keys()]).toEqual(keys);
    expect(await old.queuedObjects()).toEqual(new Map());
  }, 180_000);

  test("previews of JSON results: readable ones stay in storage, others come back", async () => {
    const answer = { ok: false, error: "no such file", body: long("json") };
    const rows = Array.from({ length: 300 }, () => ({ id: crypto.randomUUID() }));
    const listed = JSON.stringify({ rows });
    const picture = JSON.stringify({ artifactId: "a1", body: long("picture") });
    const text = (value: string) => ({ content: [{ type: "text", text: value }] });
    const chat = await chatWith([
      output("t1", long("text")),
      output("j1", listed),
      output("j2", { ...text(listed), isError: true }),
      output("j3", [{ type: "text", text: listed }]),
      output("j4", { type: "text", text: JSON.stringify(answer) }),
      // Too many fields to stay short, an image, and cut-off JSON.
      output("w1", JSON.stringify({ ...answer, rows: [wide()] })),
      output("w2", text(picture)),
      output("w3", listed.slice(0, -5)),
      output("p1", `-----BEGIN PRIVATE KEY-----\n${long("key")}`),
    ]);
    const options: ListSessionEventPageOptions = {
      includeTypes: ["agent.toolCall.output"],
      toolOutputPreview: true,
    };
    const previews = (await page(chat, options)).events;
    expect(
      previews
        .filter((event) => "outputPreview" in (event.payload as Payload))
        .map((event) => (event.payload as Payload).id),
    ).toEqual(["t1"]);
    const { storage } = memoryStorage();
    // Each call in a file of its own. Before they move, only what a preview would
    // have to put back is counted.
    await worker("compare", storage, 1).pass();
    const compared = reader(storage, "compare");
    await compared.read(chat, options);
    const [w1, w2, w3] = previews.slice(5, 8).map((event) => JSON.stringify(event.payload).length);
    const others = expect.objectContaining({
      result: [2, expect.any(Number)],
      picture: [1, expect.any(Number)],
    });
    expect(compared.counts()).toEqual(others);
    expect(Object.keys(compared.counts())).toHaveLength(2);
    expect(compared.counts().result![1]).toBeGreaterThanOrEqual(w1! + w3!);
    expect(compared.counts().picture![1]).toBeGreaterThanOrEqual(w2!);
    await shared.admin`update session_tool_call_files set put_back_at = null`;
    expect(await worker("move", storage, 1).pass()).toMatchObject({ movedRows: 8 });
    const only = (count: number) => ({
      ...options,
      before: previews[count]!.sequence,
    });
    const readable = (await page(chat, only(5))).events.map((event) => event.payload as any);
    expect(readable[0]).toEqual(previews[0]!.payload);
    const short = { rows: rows.slice(0, 8) };
    expect(JSON.parse(readable[1].output)).toEqual(short);
    expect(readable[2].output.isError).toBe(true);
    expect(JSON.parse(readable[2].output.content[0].text)).toEqual(short);
    expect(JSON.parse(readable[3].output[0].text)).toEqual(short);
    expect(JSON.parse(readable[4].output.text)).toMatchObject({ ok: false, error: "no such file" });
    for (const payload of readable) {
      const { outputPreview, ...rest } = payload;
      expect(outputPreview).toMatchObject({ truncated: true, shape: "structured" });
      expect(outputPreview.previewBytes).toBeLessThan(3_000);
      expect(outputPreview.originalBytes).toBeGreaterThan(4_096);
      expect(JSON.stringify(rest)).not.toContain("opengeniStoredPayload");
    }
    expect(await shortened(chat)).toHaveLength(8);

    await expect(page(chat, options)).rejects.toThrow(StoredToolCallsNeededError);
    const { counts, read } = reader(storage);
    const back = (await read(chat, options)).events;
    expect(back.slice(5)).toEqual(previews.slice(5));
    expect(counts()).toEqual(compared.counts());
    expect((await shortened(chat)).map((row) => row.call)).toEqual(["t1", "j1", "j2", "j3", "j4"]);
    expect((await read(chat, { ...options, toolOutputPreview: false })).events).toEqual(
      (await page(chat, { ...options, toolOutputPreview: false })).events,
    );
    expect(await shortened(chat)).toHaveLength(0);
  }, 120_000);

  test("a page is planned by the size of the whole content", async () => {
    const chat = await chatWith();
    const { storage } = memoryStorage();
    const budget = 40_000;
    const pages = async (read: typeof page) => {
      const sizes: number[] = [];
      for (let after = 0, more = true; more;) {
        const next = await read(chat, { after, maxBytes: budget });
        sizes.push(next.events.length);
        after = next.nextAfter!;
        more = next.hasMore;
      }
      return sizes;
    };
    const before = await pages(page);
    await worker("move", storage).pass();
    expect(await pages(reader(storage).read as typeof page)).toEqual(before);
  }, 120_000);

  test("compare counts what readers would have brought back, once", async () => {
    const chat = await chatWith();
    const { storage } = memoryStorage();
    await worker("compare", storage).pass();
    const [file] = await filesOf(chat);
    const { counted, counts, read } = reader(storage, "compare");
    await read(chat, { includeTypes: ["agent.toolCall.output"], toolOutputPreview: true });
    // Of the kept results two are whole in previews too, so take the file's own away.
    counted.length = 0;
    await shared.admin`update session_tool_call_files set put_back_at = null`;
    await read(chat);
    await read(chat);
    expect(counts()).toEqual({
      arguments: [3, expect.any(Number)],
      result: [3, expect.any(Number)],
    });
    expect(counts().arguments![1] + counts().result![1]).toBe(file!.chars);
    expect(new Set(counted.map((count) => count.reader))).toEqual(new Set(["events_page"]));
  }, 120_000);

  test("counts say what was asked for, and what came along in the same file", async () => {
    const pictureText = JSON.stringify({ artifactId: "a1", body: long("picture") });
    const chat = await chatWith([
      created("r1", "machines__run_on", "{}"),
      output("r1", long("remote")),
      created("r2", "tool_invoke", JSON.stringify({ name: "machines__run_on" })),
      output("r2", long("remote too")),
      created("n1", "not_run_on_it", "{}"),
      output("n1", long("text")),
      output("i1", { content: [{ type: "text", text: pictureText }] }),
      created("a1", "write", { body: long("arguments") }),
    ]);
    const { storage } = memoryStorage();
    await worker("compare", storage).pass();
    const [file] = await filesOf(chat);
    expect(file).toMatchObject({ calls: 5 });
    const rows = await rowsOf(chat);
    const only = (type: string, call: string) => {
      const { sequence } = rows.find((row) => row.type.endsWith(type) && row.call === call)!;
      return { after: sequence - 1, before: sequence + 1 };
    };
    const sizeOf = (type: string, call: string) =>
      rows.find((row) => row.type.endsWith(type) && row.call === call)!.payload.length;
    const cases = [
      ["output", "r1", "run_on"],
      ["output", "r2", "run_on"],
      ["output", "n1", "result"],
      ["output", "i1", "picture"],
      ["created", "a1", "arguments"],
    ] as const;
    for (const mode of ["compare", "move"] as const) {
      for (const [type, call, content] of cases) {
        await shared.admin`update session_tool_call_files set put_back_at = null`;
        await shared.admin`update session_tool_call_storage set check_after = now()`;
        if (mode === "move") {
          expect(await worker("move", storage).pass()).toMatchObject({ movedRows: 5 });
        }
        const { counts, read } = reader(storage, mode);
        await read(chat, only(type, call));
        const size = sizeOf(type, call);
        expect(counts()).toEqual({ [content]: [1, size], neighbour: [4, file!.chars - size] });
        // The rest came along, so nothing more is counted.
        await read(chat);
        expect(counts()).toEqual({ [content]: [1, size], neighbour: [4, file!.chars - size] });
      }
    }
    // A chat's whole page asks for everything in the file.
    await shared.admin`update session_tool_call_files set put_back_at = null`;
    const { counts, read } = reader(storage, "compare");
    await read(chat);
    expect(Object.keys(counts()).sort()).toEqual(["arguments", "picture", "result", "run_on"]);
    expect(counts().run_on![0]).toBe(2);
  }, 180_000);

  test("compare counts the same as move for agents and for rows that draw their result", async () => {
    const listed = () =>
      JSON.stringify({ rows: Array.from({ length: 300 }, () => ({ id: crypto.randomUUID() })) });
    const text = (value: string) => ({ content: [{ type: "text", text: value }] });
    const chat = await chatWith([
      created("r1", "machines__run_on", "{}"),
      output("r1", text(listed())),
      created("s1", "tool_invoke", JSON.stringify({ name: "docs__knowledge_search" })),
      output("s1", text(listed())),
      created("g1", "files__list", "{}"),
      output("g1", text(listed())),
      // Its preview is text alone, so its JSON can't stay readable there.
      output("w1", { ...text(listed()), structuredContent: wide() }),
    ]);
    const { storage } = memoryStorage();
    await worker("compare", storage, 1).pass();
    const options: ListSessionEventPageOptions = {
      includeTypes: ["agent.toolCall.output"],
      toolOutputPreview: true,
    };
    const compared = reader(storage, "compare");
    await compared.read(chat, options);
    expect(compared.counts()).toEqual({
      run_on: [1, expect.any(Number)],
      result: [2, expect.any(Number)],
    });

    await shared.admin`update session_tool_call_files set put_back_at = null`;
    await shared.admin`update session_tool_call_storage set check_after = now()`;
    expect(await worker("move", storage, 1).pass()).toMatchObject({ movedRows: 4 });
    const moved = reader(storage);
    // As the row does: the preview, then its own result.
    for (const event of (await moved.read(chat, options)).events) {
      const { id, outputPreview } = event.payload as Payload;
      expect(Boolean(outputPreview)).toBe(id !== "w1");
      if (id === "r1" || id === "s1") {
        await moved.read(chat, { after: event.sequence - 1, before: event.sequence + 1 });
      }
    }
    expect(moved.counts()).toEqual(compared.counts());
    expect((await shortened(chat)).map((row) => row.call)).toEqual(["g1"]);

    const other = await chatWith();
    await shared.admin`update session_tool_call_storage set check_after = now()`;
    await worker("compare", storage).pass();
    const before = reader(storage, "compare");
    await before.agentRead(other);
    expect(before.counts()).toEqual({
      result: [3, expect.any(Number)],
      neighbour: [3, expect.any(Number)],
    });
    await shared.admin`update session_tool_call_files set put_back_at = null
      where session_id = ${other.sessionId}`;
    await shared.admin`update session_tool_call_storage set check_after = now()`;
    await worker("move", storage).pass();
    expect(await shortened(other)).toHaveLength(LARGE);
    const after = reader(storage);
    await after.agentRead(other);
    expect(after.counts()).toEqual(before.counts());
    expect(new Set(after.counted.map((count) => count.reader))).toEqual(
      new Set(["agent_event_read"]),
    );
  }, 180_000);

  test("storage that fails halfway through a page gives an error, and later the page", async () => {
    const chat = await chatWith();
    const whole = (await page(chat)).events;
    const { storage } = memoryStorage();
    await worker("move", storage, 6).pass();
    const files = await filesOf(chat);
    expect(files.length).toBeGreaterThan(1);
    const failing = {
      ...storage,
      getObjectRange: async (input: { key: string; start: number; endInclusive: number }) => {
        if (input.key === files.at(-1)!.key) throw new Error("storage is down");
        return await storage.getObjectRange(input);
      },
    };
    const failed = reader(failing);
    await expect(failed.read(chat)).rejects.toMatchObject({ status: 503 });
    // What came back before it failed is counted.
    const back = Object.values(failed.counts()).reduce((sum, [calls]) => sum + calls, 0);
    expect(back).toBe(files.slice(0, -1).reduce((sum, file) => sum + file.calls, 0));
    await expect(reader(null).read(chat)).rejects.toMatchObject({ status: 503 });
    expect((await filesOf(chat)).map((file) => file.moved)).toEqual(
      files.map((_, index) => index === files.length - 1),
    );
    expect((await reader(storage).read(chat)).events).toEqual(whole);
  }, 120_000);

  test("a database that can't be written gives a clear error, never the short version", async () => {
    const chat = await chatWith();
    const { storage } = memoryStorage();
    await worker("move", storage).pass();
    const url = new URL(shared.appUrl);
    url.searchParams.set("options", "-c default_transaction_read_only=on");
    const readOnly = createDb(url.toString());
    try {
      await expect(
        withStoredToolCalls(
          { db: readOnly.db, objectStorage: storage as unknown as ObjectStorage },
          "events_page",
          chat,
          () => listSessionEventPage(readOnly.db, chat.workspaceId, chat.sessionId, {}),
        ),
      ).rejects.toMatchObject({ status: 503 });
    } finally {
      await readOnly.close();
    }
    expect(await shortened(chat)).toHaveLength(LARGE);
  }, 120_000);

  test("readers at the same time, and readers while a pass moves the rows", async () => {
    const chat = await chatWith();
    const before = await contents(chat);
    const whole = (await page(chat)).events;
    const { storage } = memoryStorage();
    await worker("move", storage, 6).pass();
    const { read } = reader(storage);
    for (const result of await Promise.all([read(chat), read(chat), read(chat)])) {
      expect(result.events).toEqual(whole);
    }
    expect(await contents(chat)).toEqual(before);
    for (let round = 0; round < 5; round += 1) {
      await old.direct(async (sql) => {
        await sql`update session_tool_call_files set put_back_at = null`;
        await sql`update session_tool_call_storage set check_after = now()`;
      });
      const [moved, ...results] = await Promise.all([
        worker("move", storage).pass(),
        read(chat),
        read(chat),
      ]);
      expect(moved).toMatchObject({ differentRows: 0, failedChats: 0 });
      for (const result of results) expect(result.events).toEqual(whole);
    }
    await read(chat);
    expect(await contents(chat)).toEqual(before);
  }, 240_000);

  test("archived chats move too, and restoring one changes nothing", async () => {
    const chat = await chatWith(undefined, 40);
    const whole = (await page(chat)).events;
    const { storage } = memoryStorage();
    const { archive, pass } = worker("move", storage);
    expect(await archive.archiveIdleSessions()).toMatchObject({ archived: 1, failed: 0 });
    const archived = await contents(chat);
    expect(await pass()).toMatchObject({ movedRows: LARGE, failedChats: 0 });
    expect((await page(chat, { payloadMode: "summary" })).events.length).toBeGreaterThanOrEqual(
      LARGE,
    );
    await reader(storage).read(chat);
    expect(await contents(chat)).toEqual(archived);
    await old.direct(async (sql) => {
      await sql`update session_tool_call_files set put_back_at = null`;
    });
    expect(await pass()).toMatchObject({ movedRows: LARGE });
    expect((await unarchiveSession(client.db, chat))?.outcome).toBe("restoring");
    expect(await archive.restoreArchivedSessions(chat)).toEqual({ restored: 1 });
    expect(await shortened(chat)).toHaveLength(LARGE);
    const events = (await reader(storage).read(chat)).events;
    const calls = (list: typeof whole) =>
      list.filter((event) => event.type.startsWith("agent.toolCall."));
    expect(calls(events)).toEqual(calls(whole));
  }, 180_000);

  test("a chat archived after its calls moved says in its transcript that they are cut", async () => {
    const chat = await chatWith(undefined, 40);
    const whole = (await page(chat)).events;
    const { objects, storage } = memoryStorage();
    const { archive, pass } = worker("move", storage);
    expect(await pass()).toMatchObject({ movedRows: LARGE });
    const moved = new Set((await shortened(chat)).map((row) => row.sequence));
    expect(await archive.archiveIdleSessions()).toMatchObject({ archived: 1, failed: 0 });
    expect(await shortened(chat)).toHaveLength(LARGE);
    const key = [...objects.keys()].find((name) => name.includes("transcript"))!;
    const text = new TextDecoder().decode(zstdDecompressSync(objects.get(key)!));
    expect(text).not.toContain("opengeniStoredPayload");
    const events = text
      .trim()
      .split("\n")
      .flatMap((line) => (JSON.parse(line) as { event?: (typeof whole)[number] }).event ?? []);
    const calls = events.filter((event) => event.type.startsWith("agent.toolCall."));
    expect(calls).toHaveLength(LARGE + kept().length);
    for (const event of calls) {
      if (moved.has(event.sequence)) {
        const facts = (event.payload as { _monitoring: Payload })._monitoring;
        expect(facts.payloadTruncated).toBe(true);
        expect(facts.projectedPayloadBytes).toBeGreaterThan(4_096);
      } else {
        expect(event).toEqual(whole.find((other) => other.id === event.id)!);
      }
    }
    // The files outlive the archiving, so the chat still reads in full.
    const read = (await reader(storage).read(chat)).events;
    expect(read.filter((event) => moved.has(event.sequence))).toEqual(
      whole.filter((event) => moved.has(event.sequence)),
    );
  }, 240_000);

  test("a fork copies no calls, so it neither waits for them nor brings them back", async () => {
    const chat = await chatWith();
    const before = await contents(chat);
    const whole = (await page(chat)).events;
    const { storage } = memoryStorage();
    const people = await Promise.all([old.colleague(chat), old.colleague(chat)]);
    const [moved, ...forks] = await Promise.all([
      worker("move", storage).pass(),
      ...people.map((person) => old.fork(chat, null, undefined, person)),
    ]);
    expect(forks).toHaveLength(2);
    expect(moved).toMatchObject({ movedRows: LARGE, differentRows: 0, failedChats: 0 });
    await old.fork(chat, null);
    const [copied] = await shared.admin<{ calls: number }[]>`
      select count(*)::integer as calls from session_events
      where session_id <> ${chat.sessionId} and type like 'agent.toolCall.%'`;
    expect(copied!.calls).toBe(0);
    expect(await shortened(chat)).toHaveLength(LARGE);
    expect((await reader(storage).read(chat)).events).toEqual(whole);
    expect(await contents(chat)).toEqual(before);
  }, 240_000);

  test("a call that changed since it was compared keeps its file from moving", async () => {
    const chat = await chatWith();
    const { storage } = memoryStorage();
    await worker("compare", storage).pass();
    const [file] = await filesOf(chat);
    await old.direct(async (sql) => {
      await sql`update session_events set payload = jsonb_set(payload, '{output}',
          to_jsonb(${long("changed")}::text))
        where session_id = ${chat.sessionId} and payload ->> 'output' like 'text result%'`;
    });
    expect(await worker("move", storage).pass()).toMatchObject({
      differentRows: 1,
      movedRows: LARGE,
      failedChats: 0,
    });
    expect((await old.queuedObjects()).get(file!.key)).toBe(true);
  }, 120_000);

  test("a scrub cleans the files, and says when a reader put content back meanwhile", async () => {
    const secret = () => [
      created("c1", "exec_command", long(`{"cmd":"${TOKEN}`)),
      output("c1", `${long("text result")}${TOKEN}${long("more")}`),
    ];
    const chat = await chatWith(secret());
    const { objects, storage } = memoryStorage();
    await worker("move", storage).pass();
    const [file] = await filesOf(chat);
    expect((await scrub(storage, chat, true)).tables.tool_call_files).toMatchObject({
      rowsMatched: 2,
      rowsChanged: 0,
    });
    expect(objects.has(file!.key)).toBe(true);
    const report = await scrub(storage, chat, false);
    expect(report.failures).toEqual([]);
    expect(report.tables.tool_call_files).toMatchObject({ rowsMatched: 2, rowsChanged: 2 });
    expect((await old.queuedObjects()).get(file!.key)).toBe(true);
    expect(JSON.stringify((await reader(storage).read(chat)).events)).not.toContain(TOKEN);

    const racing = await chatWith(secret());
    await worker("move", storage).pass();
    let reads = 0;
    const slow = {
      ...storage,
      getObjectRange: async (input: { key: string; start: number; endInclusive: number }) => {
        // The scrub's first look at the file: a reader takes its content just then.
        if ((reads += 1) === 1) await reader(storage).read(racing);
        return await storage.getObjectRange(input);
      },
    };
    const raced = await scrub(slow, racing, false);
    const left = (await contents(racing)).some((row) => row.includes(TOKEN));
    expect(left && raced.failures.length === 0).toBe(false);
    expect(raced.failures).toEqual([
      { sessionId: racing.sessionId, table: "tool_call_files", code: "stored_file_changed" },
    ]);
    expect((await scrub(storage, racing, false)).failures).toEqual([]);
    expect(JSON.stringify((await reader(storage).read(racing)).events)).not.toContain(TOKEN);
  }, 180_000);

  test("deleting the chat queues its files", async () => {
    const chat = await chatWith();
    const { objects, storage } = memoryStorage();
    await worker("move", storage).pass();
    expect((await deleteSessionTreeIfQuiescent(client.db, chat)).status).toBe("deleted");
    expect([...(await old.queuedObjects()).keys()].sort()).toEqual([...objects.keys()].sort());
  }, 120_000);
});
