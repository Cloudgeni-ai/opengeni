import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  bootstrapWorkspace,
  clearedContextMarkerItem,
  createDb,
  createSession,
  readActiveSessionHistory,
  withWorkspaceRls,
} from "../src/index";
import * as schema from "../src/schema";

// session_history_items holds the model history in item_ordered (the bytes the
// model is sent). item is a jsonb mirror of it that only rows from before 2290
// still have. Nothing writes it any more, and every reader must work from
// item_ordered alone, so the column can go without changing a model request.

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-history-mirror-independence");
  if (!acquired) throw new Error("Restricted PostgreSQL fixture required");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 2 });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

function screenshot(bytes: number): string {
  return `data:image/png;base64,${"A".repeat(bytes)}`;
}

async function sessionFixture() {
  const id = crypto.randomUUID();
  const {
    workspaceGrants: [grant],
  } = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: id,
    accountName: "History mirror",
    workspaceExternalSource: "test",
    workspaceExternalId: id,
    workspaceName: "History mirror",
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

/** History that exercises every reader input: messages, a context clear, images
 * to elide, tool exchanges, reasoning, stored key order that jsonb would sort,
 * and text jsonb would normalize. */
function transcript(): Array<{ item: Record<string, unknown>; active: boolean }> {
  const rows: Array<{ item: Record<string, unknown>; active: boolean }> = [
    { item: { type: "message", role: "user", content: "before the clear" }, active: false },
    { item: clearedContextMarkerItem(), active: true },
    {
      item: {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: 'Fill in the form: «ø» \u2028 "quoted" \\ end' },
          { type: "input_image", image: screenshot(6_000) },
        ],
      },
      active: true,
    },
  ];
  for (let step = 0; step < 5; step += 1) {
    const callId = `call_${step}`;
    rows.push({
      item: {
        type: "function_call",
        callId,
        name: "browser_screenshot",
        arguments: "{}",
        status: "completed",
      },
      active: true,
    });
    rows.push({
      item: {
        type: "function_call_result",
        callId,
        name: "browser_screenshot",
        status: "completed",
        output: [
          { type: "input_text", text: `step ${step}` },
          { type: "input_image", image: screenshot(6_000) },
        ],
      },
      active: true,
    });
  }
  rows.push({
    item: {
      type: "reasoning",
      id: "rs_1",
      content: [],
      providerData: { encryptedContent: "QUJD".repeat(500) },
    },
    active: true,
  });
  // Keys out of jsonb's sort order, a duplicate-free nested object and numbers
  // jsonb would print differently (1.0, 1e2): only item_ordered keeps them.
  rows.push({
    item: { zeta: 1, type: "message", alpha: { b: 2, a: 1 }, role: "assistant", content: "done" },
    active: true,
  });
  return rows;
}

async function reads(fixture: Awaited<ReturnType<typeof sessionFixture>>) {
  const scope = [client.db, fixture.workspaceId, fixture.sessionId] as const;
  const complete = await readActiveSessionHistory(...scope);
  const out: Record<string, unknown> = { complete };
  out.bytes = await readActiveSessionHistory(...scope, {
    limits: { jsonBytes: Math.floor(complete.footprint.jsonBytes * 0.6) },
    overLimit: "bounded_recovery",
  });
  out.tightBytes = await readActiveSessionHistory(...scope, {
    limits: { jsonBytes: 4_000 },
    overLimit: "bounded_recovery",
  });
  out.nodes = await readActiveSessionHistory(...scope, {
    limits: { jsonNodes: Math.floor(complete.footprint.jsonNodes * 0.6) },
    overLimit: "bounded_recovery",
  });
  out.properties = await readActiveSessionHistory(...scope, {
    limits: { jsonProperties: Math.floor(complete.footprint.jsonProperties * 0.6) },
    overLimit: "bounded_recovery",
  });
  out.transcript = await readActiveSessionHistory(...scope, { rows: "stored_transcript" });
  return JSON.stringify(out);
}

async function mirrors(fixture: { sessionId: string }) {
  const rows = await shared.admin<{ item: unknown }[]>`select item from session_history_items
    where session_id = ${fixture.sessionId} order by position`;
  return rows.map((row) => row.item);
}

/** Stores a mirror as rows from before 2290 have it, or `item` in every row. */
async function storeMirror(fixture: { sessionId: string }, item?: Record<string, string>) {
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update session_history_items
      set item = coalesce(${item ? tx.json(item) : null}::jsonb, item_ordered::jsonb)
      where session_id = ${fixture.sessionId}`;
  });
}

describe("model history", () => {
  test("read identical bytes, footprints and recovery plans whatever the jsonb mirror holds", async () => {
    const fixture = await sessionFixture();
    const rows = transcript();
    await withWorkspaceRls(client.db, fixture.workspaceId, async (db) => {
      await db.insert(schema.sessionHistoryItems).values(
        rows.map((row, position) => ({
          accountId: fixture.accountId,
          workspaceId: fixture.workspaceId,
          sessionId: fixture.sessionId,
          turnId: null,
          position,
          item: row.item,
          active: row.active,
        })),
      );
    });
    const withoutMirror = await reads(fixture);
    // The fixture exercises the paths it claims to.
    const parsed = JSON.parse(withoutMirror) as Record<
      string,
      { recovery: unknown; items: unknown[] }
    >;
    for (const mode of ["bytes", "tightBytes", "nodes", "properties"]) {
      expect(parsed[mode]!.recovery).not.toBeNull();
    }
    expect(parsed.transcript!.items.length).toBe(rows.length - 1);
    expect(withoutMirror).toContain('"zeta":1,"type":"message","alpha":{"b":2,"a":1}');

    expect(await mirrors(fixture)).toEqual(rows.map(() => null));

    const other = { type: "message", role: "user", content: "not what item_ordered says" };
    await storeMirror(fixture, other);
    expect(await mirrors(fixture)).toEqual(rows.map(() => other));
    expect(await reads(fixture)).toBe(withoutMirror);
  });

  test("no write stores the jsonb mirror", async () => {
    const fixture = await sessionFixture();
    const { sessionId } = fixture;
    const first = { type: "function_call", callId: "c1", name: "t", arguments: "{}" };
    const second = { type: "function_call_result", callId: "c2", output: "ok" };
    await insertStored(fixture, [JSON.stringify(first)]);
    // A writer that only knows item still works: item_ordered is taken from it.
    await shared.admin`insert into session_history_items
      (account_id, workspace_id, session_id, turn_id, position, item, item_codec_version)
      values (${fixture.accountId}, ${fixture.workspaceId}, ${sessionId}, null, 1,
        ${shared.admin.json(second)}, 1)`;
    const stored = () => shared.admin<
      { mirror: unknown; item: unknown; tool_call_id: string | null; codec: number | null }[]
    >`select item as mirror, item_ordered as item, tool_call_id, item_codec_version as codec
      from session_history_items where session_id = ${sessionId} order by position`;
    const row = (item: { callId: string }, codec: number | null) => ({
      mirror: null,
      item,
      tool_call_id: item.callId,
      codec,
    });
    expect([...(await stored())]).toEqual([row(first, null), row(second, 1)]);

    // Rows from before still have a mirror. Changing the content removes it.
    await storeMirror(fixture);
    const changed = { ...first, callId: "c3" };
    await shared.admin`update session_history_items
      set item_ordered = ${JSON.stringify(changed)}::text::json
      where session_id = ${sessionId} and position = 0`;
    expect([...(await stored())]).toEqual([
      row(changed, null),
      { ...row(second, 1), mirror: second },
    ]);

    // Clearing it keeps the content and its codec version, on a row that has
    // the mirror and on one that doesn't.
    await shared.admin`update session_history_items set item = null
      where session_id = ${sessionId}`;
    expect([...(await stored())]).toEqual([row(changed, null), row(second, 1)]);

    // A writer that changes only item still changes the content, and loses the
    // codec version it left unchanged, as before.
    const last = { ...second, callId: "c4" };
    await shared.admin`update session_history_items set item = ${shared.admin.json(last)}
      where session_id = ${sessionId} and position = 1`;
    expect([...(await stored())]).toEqual([row(changed, null), row(last, null)]);

    // Other updates leave an older row's mirror where it is.
    await storeMirror(fixture);
    await shared.admin`update session_history_items set active = false
      where session_id = ${sessionId}`;
    expect(await mirrors(fixture)).toEqual([changed, last]);
  });

  /**
   * The aliases a text gives the table, that it then reads the mirror through.
   * Drizzle's `item` is item_ordered, so in the source only an `item` that SQL
   * goes on with counts.
   */
  function mirrorReads(source: string, then = ""): string[] {
    const text = source.replace(/--.*$/gm, "").replace(/\$\{[^{}]*\}/g, "");
    const aliases = new Set(["session_history_items"]);
    for (const match of text.matchAll(/\bsession_history_items\s+(?:as\s+)?([a-z_]\w*)/gi))
      aliases.add(match[1]!);
    return [...aliases].filter((alias) => new RegExp(`\\b${alias}\\.item\\b${then}`).test(text));
  }

  test("nothing in the database reads the jsonb mirror", async () => {
    expect(
      mirrorReads("select history.item ->> 'a' from session_history_items history where true"),
    ).toEqual(["history"]);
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
        (definition.includes("session_history_items") && mirrorReads(definition).length > 0) ||
        (fires && /\b(?:NEW|OLD)\.item\b/.test(definition)),
    );
    // The triggers for a writer that still sets it, and the one that clears it.
    expect(reading.map((routine) => routine.name).sort()).toEqual([
      "derive_session_history_item_tool_call_id()",
      "opengeni_private.fence_legacy_lossless_content_update()",
      "sync_session_history_items_ordered()",
    ]);
    // Views, policies, indexes, constraints and trigger column lists. PostgreSQL
    // 18 also stores NOT NULL as a constraint.
    const depending = await shared.admin<{ name: string }[]>`
      select pg_describe_object(dependency.classid, dependency.objid, dependency.objsubid) as name
      from pg_depend dependency
      join pg_attribute attribute on attribute.attrelid = dependency.refobjid
        and attribute.attnum = dependency.refobjsubid
      where dependency.refclassid = 'pg_class'::regclass
        and dependency.refobjid = 'session_history_items'::regclass and attribute.attname = 'item'
        and not exists (select 1 from pg_constraint required
          where dependency.classid = 'pg_constraint'::regclass
            and required.oid = dependency.objid and required.contype = 'n')
      order by 1`;
    expect(depending.map((row) => row.name)).toEqual([
      "trigger a_sync_ordered_model_history on table session_history_items",
      "trigger session_history_items_lossless_legacy_update_fence on table session_history_items",
      "trigger session_history_items_tool_call_id on table session_history_items",
    ]);
  });

  test("no SQL in the source reads the jsonb mirror", async () => {
    const root = new URL("../../../", import.meta.url).pathname;
    const reading: string[] = [];
    for (const pattern of ["packages/*/src/**/*.ts", "apps/*/src/**/*.ts", "scripts/**/*.ts"]) {
      for await (const path of new Bun.Glob(pattern).scan({ cwd: root })) {
        if (path.includes("node_modules")) continue;
        const source = await readFile(`${root}${path}`, "utf8");
        if (!source.includes("session_history_items")) continue;
        if (mirrorReads(source, "\\s*(?:->|@>|#>|::|`|as\\b)").length > 0) reading.push(path);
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
