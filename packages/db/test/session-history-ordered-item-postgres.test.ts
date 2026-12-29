import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { eq } from "drizzle-orm";
import {
  bootstrapWorkspace,
  clearedContextMarkerItem,
  createDb,
  createSession,
  readActiveSessionHistory,
  withWorkspaceRls,
} from "../src/index";
import * as schema from "../src/schema";

// session_history_items holds the model history once, in item_ordered: the
// bytes the model is sent. It had a jsonb copy in a column called item until
// 2291.

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-history-ordered-item");
  if (!acquired) throw new Error("Restricted PostgreSQL fixture required");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 2 });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function sessionFixture() {
  const id = crypto.randomUUID();
  const {
    workspaceGrants: [grant],
  } = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: id,
    accountName: "Model history",
    workspaceExternalSource: "test",
    workspaceExternalId: id,
    workspaceName: "Model history",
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
  return { accountId: grant.accountId, workspaceId: grant.workspaceId, sessionId: session.id };
}

describe("model history", () => {
  /**
   * The aliases a text gives the table, that it then reads the dropped column
   * through. Drizzle's `item` is item_ordered, so in the source only an `item`
   * that SQL goes on with counts. Includes writes: an INSERT or COPY that lists
   * the column, and an UPDATE that sets it.
   */
  function droppedColumnReads(source: string, then = ""): string[] {
    const text = source.replace(/--.*$/gm, "").replace(/\$\{[^{}]*\}/g, "");
    const aliases = new Set(["session_history_items"]);
    for (const match of text.matchAll(/\bsession_history_items\s+(?:as\s+)?([a-z_]\w*)/gi))
      aliases.add(match[1]!);
    const uses = [...aliases].filter((alias) =>
      new RegExp(`\\b${alias}\\.item\\b${then}`).test(text),
    );
    const listed = [
      ...text.matchAll(
        /\b(?:insert\s+into|copy)\s+(?:\w+\.)?session_history_items\b[^(;]*\(([^)]*)\)/gi,
      ),
    ].some((match) => match[1]!.split(",").some((column) => column.trim() === "item"));
    const set =
      /\bupdate\s+(?:only\s+)?(?:\w+\.)?session_history_items\b[^;]*?\bset\b(?:(?!\bwhere\b)[^;])*?\bitem\s*=/i;
    if (listed || set.test(text)) uses.push("(write)");
    const selected = [
      ...text.matchAll(
        /\bselect\s((?:(?!\bselect\b|\bfrom\b)[^;])*)\bfrom\s+(?:only\s+)?(?:\w+\.)?session_history_items\b/gi,
      ),
    ].some((match) =>
      match[1]!
        .split(",")
        .some((column) => /^(?:\w+\.)?item(?:\s+as\s+\w+)?$/i.test(column.trim())),
    );
    if (selected) uses.push("(select)");
    return uses;
  }

  test("no routine in the database reads or writes the dropped jsonb copy", async () => {
    expect(
      droppedColumnReads(
        "select history.item ->> 'a' from session_history_items history where true",
      ),
    ).toEqual(["history"]);
    for (const write of [
      "insert into session_history_items (id, item, position) values (1, '{}', 1)",
      "COPY public.session_history_items (item) FROM stdin",
      "update session_history_items h set active = true, item = null where id = 1",
    ])
      expect(droppedColumnReads(write)).toEqual(["(write)"]);
    expect(
      droppedColumnReads("select position, item, active from session_history_items where true"),
    ).toEqual(["(select)"]);
    expect(
      droppedColumnReads("select id, item_ordered as item from session_history_items"),
    ).toEqual([]);
    expect(
      droppedColumnReads("insert into session_history_items (id, item_ordered) values (1, '{}')"),
    ).toEqual([]);
    const routines = await shared.admin<
      { name: string; definition: string; fires: boolean }[]
    >`select routine.oid::regprocedure::text as name,
        pg_get_functiondef(routine.oid) as definition,
        exists (select 1 from pg_trigger hook where hook.tgfoid = routine.oid
          and hook.tgrelid = 'session_history_items'::regclass) as fires
      from pg_proc routine
      join pg_namespace space on space.oid = routine.pronamespace
      where space.nspname not in ('pg_catalog', 'information_schema')
        and routine.prokind in ('f', 'p')`;
    const reading = routines.filter(
      ({ definition, fires }) =>
        (definition.includes("session_history_items") &&
          droppedColumnReads(definition).length > 0) ||
        (fires && /\b(?:NEW|OLD)\.item\b/.test(definition)),
    );
    expect(reading.map((routine) => routine.name)).toEqual([]);
    const columns = await shared.admin<{ name: string }[]>`
      select attname as name from pg_attribute
      where attrelid = 'session_history_items'::regclass and attnum > 0 and not attisdropped
        and attname like 'item%' order by 1`;
    expect(columns.map((column) => column.name)).toEqual([
      "item_codec_version",
      "item_file_id",
      "item_ordered",
    ]);
  });

  test("no SQL in the source reads or writes the dropped jsonb copy", async () => {
    const root = new URL("../../../", import.meta.url).pathname;
    const reading: string[] = [];
    for (const pattern of ["packages/*/src/**/*.ts", "apps/*/src/**/*.ts", "scripts/**/*.ts"]) {
      for await (const path of new Bun.Glob(pattern).scan({ cwd: root })) {
        if (path.includes("node_modules")) continue;
        const source = await readFile(`${root}${path}`, "utf8");
        if (!source.includes("session_history_items")) continue;
        if (droppedColumnReads(source, "\\s*(?:->|@>|#>|::|`|as\\b)").length > 0)
          reading.push(path);
      }
    }
    expect(reading).toEqual([]);
  });

  // A context clear is the latest turn-less row equal to the marker as a JSON
  // value. How its stored text looks (whitespace of any length, key order,
  // escapes, an earlier duplicate key) must not decide whether it counts.
  const marker = JSON.stringify(clearedContextMarkerItem());
  const storedMarkers: Array<[string, string, boolean]> = [
    ["compact", marker, true],
    ["padded past any size cut-off", `${" ".repeat(4_200)}${marker}`, true],
    [
      "keys reordered and escaped",
      '{"content":"[context \\u0063leared]","role":"user","type":"message"}',
      true,
    ],
    [
      "an earlier duplicate key",
      '{"type":"message","role":"user","content":"stale","content":"[context cleared]"}',
      true,
    ],
    [
      "the marker's content with another key",
      '{"type":"message","role":"user","content":"[context cleared]","extra":1}',
      false,
    ],
  ];
  for (const [name, stored, isClear] of storedMarkers) {
    test(`the stored transcript starts at a clear stored ${name}: ${isClear}`, async () => {
      const fixture = await sessionFixture();
      const rows = [
        {
          text: JSON.stringify({ type: "message", role: "user", content: "PRE_CLEAR" }),
          active: false,
        },
        { text: stored, active: true },
        {
          text: JSON.stringify({ type: "message", role: "assistant", content: "AFTER" }),
          active: true,
        },
      ];
      for (const [position, row] of rows.entries()) {
        await shared.admin`insert into session_history_items
          (account_id, workspace_id, session_id, turn_id, position, item_ordered, active)
          values (${fixture.accountId}, ${fixture.workspaceId}, ${fixture.sessionId}, null,
            ${position}, ${row.text}::text::json, ${row.active})`;
      }
      const { items } = await readActiveSessionHistory(
        client.db,
        fixture.workspaceId,
        fixture.sessionId,
        { rows: "stored_transcript" },
      );
      expect(items).toHaveLength(isClear ? 2 : 3);
      expect(JSON.stringify(items).includes("PRE_CLEAR")).toBe(!isClear);
      expect(JSON.stringify(items.at(-1))).toContain("AFTER");
    });
  }

  async function insertStored(
    fixture: Awaited<ReturnType<typeof sessionFixture>>,
    stored: string[],
  ) {
    for (const [position, text] of stored.entries()) {
      await shared.admin`insert into session_history_items
        (account_id, workspace_id, session_id, turn_id, position, item_ordered)
        values (${fixture.accountId}, ${fixture.workspaceId}, ${fixture.sessionId}, null,
          ${position}, ${text}::text::json)`;
    }
  }

  test("the stored transcript starts at the latest of several clears", async () => {
    const fixture = await sessionFixture();
    const said = (content: string) => JSON.stringify({ type: "message", role: "user", content });
    await insertStored(fixture, [
      said("FIRST"),
      marker,
      said("SECOND"),
      marker,
      // A tool result whose output quotes the marker is not a clear.
      JSON.stringify({ type: "function_call", callId: "c1", name: "t", arguments: "{}" }),
      JSON.stringify({
        type: "function_call_result",
        callId: "c1",
        content: "[context cleared]",
        output: "[context cleared]",
      }),
      said("THIRD"),
    ]);
    const { items } = await readActiveSessionHistory(
      client.db,
      fixture.workspaceId,
      fixture.sessionId,
      { rows: "stored_transcript" },
    );
    expect(items).toHaveLength(4);
    expect(JSON.stringify(items)).not.toMatch(/FIRST|SECOND/);
    expect(JSON.stringify(items.at(-1))).toContain("THIRD");
  });

  test("an update of another column leaves a row's large value where it is", async () => {
    const fixture = await sessionFixture();
    // Random, so that it is stored outside the row also when compressed.
    const content = Buffer.from(crypto.getRandomValues(new Uint8Array(12_000))).toString("base64");
    await insertStored(fixture, [JSON.stringify({ type: "message", role: "user", content })]);
    // A connection of its own: once a transaction has set the scrub's marker,
    // it reads as '' there and no longer as NULL.
    const own = createDb(shared.appUrl, { max: 1 });
    try {
      const [table] = await shared.admin<{ large: string }[]>`
        select reltoastrelid::regclass::text as large from pg_class
        where oid = 'session_history_items'::regclass`;
      const largeValues = async () =>
        (await shared.admin.unsafe(`select distinct chunk_id::text as id from ${table!.large}`))
          .map((row) => row.id as string)
          .sort();
      const before = await largeValues();
      expect(before.length).toBeGreaterThan(0);
      const updated = await withWorkspaceRls(own.db, fixture.workspaceId, (tx) =>
        tx
          .update(schema.sessionHistoryItems)
          .set({ active: false })
          .where(eq(schema.sessionHistoryItems.sessionId, fixture.sessionId))
          .returning({ id: schema.sessionHistoryItems.id }),
      );
      expect(updated).toHaveLength(1);
      expect(await largeValues()).toEqual(before);
    } finally {
      await own.close();
    }
  });

  test("only reasoning and compaction rows can be marked as rejected provider data", async () => {
    const fixture = await sessionFixture();
    await insertStored(fixture, [
      JSON.stringify({ type: "message", role: "user", content: "hello" }),
      JSON.stringify({ type: "reasoning", id: "rs_1", content: [] }),
      JSON.stringify({ type: "compaction", id: "cmp_1" }),
    ]);
    const invalidate = async (position: number) => {
      try {
        // Only the check is under test: the attempt it names does not exist.
        await shared.admin.begin(async (tx) => {
          await tx`set local session_replication_role = replica`;
          await tx`update session_history_items
            set provider_artifact_invalidated_at = now(),
              provider_artifact_invalidation_reason = 'encrypted_content_rejected',
              provider_artifact_invalidated_by_attempt_id = ${crypto.randomUUID()}
            where session_id = ${fixture.sessionId} and position = ${position}`;
        });
        return "accepted";
      } catch (error) {
        return (error as { constraint_name?: string }).constraint_name;
      }
    };
    expect([await invalidate(0), await invalidate(1), await invalidate(2)]).toEqual([
      "session_history_items_provider_artifact_invalidation_shape_chk",
      "accepted",
      "accepted",
    ]);
  });
});
