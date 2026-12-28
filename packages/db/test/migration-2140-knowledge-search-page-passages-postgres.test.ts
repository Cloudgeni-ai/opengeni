import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  appendKnowledgeIndexChunks,
  claimKnowledgeIndexJobs,
  completeKnowledgeIndexJob,
  createDb,
  listKnowledgeEntries,
  saveKnowledgeEntry,
  type KnowledgeContext,
} from "../src";

// Migration 2140: search ranks every visible entry by similarity alone and
// chooses passages only for the entries on the page.
let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("knowledge-page-passages");
  if (!acquired) throw new Error("Knowledge page passages verification requires PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 6 });
}, 900_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

const MODEL = "page-passages";
const WORDS = ["renewal", "notice", "invoice", "harbour", "ferry", "granite", "lantern", "orchard"];

// A small repeatable generator, so a failure can be reproduced.
function generator(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

/**
 * Entries of one to five passages. Words, vectors and lengths repeat, so
 * scores tie; every seventh entry has no vectors, and half are personal.
 */
async function corpus(count: number): Promise<KnowledgeContext> {
  const random = generator(2140);
  const accountId = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  await shared.admin`INSERT INTO managed_accounts(id,name) VALUES(${accountId},'Page passages')`;
  await shared.admin`INSERT INTO workspaces(id,account_id,name) VALUES(${workspaceId},${accountId},'Page')`;
  const context: KnowledgeContext = {
    accountId,
    workspaceId,
    actor: {
      kind: "human",
      principalKind: "human_session",
      subjectId: `user:${crypto.randomUUID()}`,
      writeScopes: ["workspace", "personal"],
      settingsScopes: ["workspace", "personal"],
      review: true,
    },
  };
  const passages = new Map<string, { text: string; embedding: number[] }[]>();
  for (let n = 0; n < count; n += 1) {
    const parts = Array.from({ length: 1 + Math.floor(random() * 5) }, () => ({
      text: `${Array.from({ length: 6 }, () => WORDS[Math.floor(random() * WORDS.length)]).join(" ")}. `,
      embedding: [Math.floor(random() * 3), Math.floor(random() * 3), 1],
    }));
    const saved = await saveKnowledgeEntry(client.db, context, {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      scope: n % 2 ? "personal" : "workspace",
      entry: {
        kind: n % 3 ? "fact" : "note",
        title: `${WORDS[n % WORDS.length]} ${n % 5}`,
        content: parts
          .map((part) => part.text)
          .join("")
          .trimEnd(),
      },
    });
    if (n % 7) passages.set(saved.revisionId, parts);
  }
  for (;;) {
    const claims = await claimKnowledgeIndexJobs(client.db, {
      model: MODEL,
      dimensions: 3,
      limit: 20,
    });
    if (claims.length === 0) break;
    for (const claim of claims) {
      const parts = passages.get(claim.revisionId);
      // Claimed and left unindexed: found by keyword only.
      if (!parts) continue;
      let start = 0;
      const chunks = parts.map((part, index, all) => {
        const text = index === all.length - 1 ? part.text.trimEnd() : part.text;
        const chunk = {
          index,
          field: "content" as const,
          start,
          end: start + text.length,
          text,
          embedding: part.embedding,
        };
        start = chunk.end;
        return chunk;
      });
      await appendKnowledgeIndexChunks(client.db, claim, 0, chunks);
      await completeKnowledgeIndexJob(client.db, claim, chunks.length);
    }
  }
  return context;
}

test("a page's scores, order and passages are those of the whole list", async () => {
  const context = await corpus(48);
  for (const mode of ["hybrid", "vector", "keyword"] as const) {
    for (const passages of [1, 3]) {
      const query = { model: MODEL, values: [1, 0, 1] };
      const read = (limit: number, cursor?: string) =>
        listKnowledgeEntries(
          client.db,
          context,
          {
            query: mode === "keyword" ? "renewal invoice granite" : '"renewal" OR "invoice"',
            mode,
            limit,
            ...(cursor ? { cursor } : {}),
          },
          mode === "keyword" ? undefined : query,
          { passages },
        );
      const whole = await read(50);
      expect(whole.nextCursor).toBeNull();
      expect(whole.entries.length).toBeGreaterThan(20);
      expect(whole.entries.some((entry) => entry.excerpts.length === passages)).toBe(true);
      // Without the page cut, every passage of an entry would be read here too.
      const paged: typeof whole.entries = [];
      let cursor: string | undefined;
      do {
        const page = await read(3, cursor);
        expect(page.entries.length).toBeLessThanOrEqual(3);
        paged.push(...page.entries);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(paged).toEqual(whole.entries);
    }
  }
}, 600_000);

test("ranking reads no passage text", async () => {
  const [routine] = await shared.admin<{ definition: string }[]>`
    SELECT pg_get_functiondef('knowledge_entry_read(uuid,uuid,jsonb,jsonb)'::regprocedure) AS definition`;
  const definition = routine!.definition;
  const scored = definition.slice(
    definition.indexOf("AS similarity"),
    definition.indexOf("), page_entries AS MATERIALIZED ("),
  );
  expect(scored.length).toBeGreaterThan(100);
  expect(scored).not.toContain("cache.text");
  // The one remaining passage choice starts from the page.
  expect(definition).toContain("FROM page_entries c");
  expect(definition).not.toContain("keyword_page");
}, 60_000);
