import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { KnowledgeEntryListRequest } from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  appendKnowledgeIndexChunks,
  claimKnowledgeIndexJobs,
  completeKnowledgeIndexJob,
  createDb,
  createSession,
  withSessionRlsActorContext,
  KNOWLEDGE_SEARCH_MAX_PASSAGES,
  listKnowledgeEntries,
  saveKnowledgeEntry,
  type KnowledgeContext,
} from "../src";
import {
  archiveKnowledgeEntry,
  reviewKnowledgeEntry,
  saveAgentLearningSettings,
} from "../src/knowledge-entries";

// Migration 2079: keyword mode finds candidates through the GIN index and
// matches any meaningful word of the query, ranked by how many and how rare.
let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("knowledge-keyword-any-word");
  if (!acquired) throw new Error("Knowledge keyword verification requires PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 8 });
}, 900_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

type Human = KnowledgeContext & { actor: Extract<KnowledgeContext["actor"], { kind: "human" }> };

async function organization() {
  const accountId = crypto.randomUUID();
  await shared.admin`INSERT INTO managed_accounts(id,name) VALUES(${accountId},'Keyword search')`;
  return accountId;
}

async function workspace(
  accountId: string,
  subjectId = `user:${crypto.randomUUID()}`,
  review = true,
): Promise<Human> {
  const workspaceId = crypto.randomUUID();
  await shared.admin`INSERT INTO workspaces(id,account_id,name) VALUES(${workspaceId},${accountId},'Keyword')`;
  await shared.admin`INSERT INTO workspace_inference_controls(workspace_id,account_id)
    VALUES(${workspaceId},${accountId})`;
  return {
    accountId,
    workspaceId,
    actor: {
      kind: "human",
      principalKind: "human_session",
      subjectId,
      writeScopes: ["workspace", "personal", "organization"],
      settingsScopes: ["workspace", "personal"],
      review,
    },
  };
}

/** A live agent attempt whose Knowledge saves wait for review. */
async function reviewFirstAgent(human: Human): Promise<KnowledgeContext> {
  const subjectId = human.actor.subjectId;
  const session = await withSessionRlsActorContext({ subjectId }, () =>
    createSession(client.db, {
      accountId: human.accountId,
      workspaceId: human.workspaceId,
      initialMessage: "Propose Knowledge",
      memoryScope: "workspace",
      resources: [],
      metadata: {},
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId },
      createdByContext: {},
    }),
  );
  await saveAgentLearningSettings(client.db, human, {
    scope: "workspace",
    source: { kind: "chat", id: session.id },
    operationId: crypto.randomUUID(),
    expectedVersion: 0,
    settings: { knowledge: "review_first" },
  });
  const turnId = crypto.randomUUID();
  const attemptId = crypto.randomUUID();
  await shared.admin.begin(async (tx) => {
    await tx`SELECT set_config('opengeni.session_inference_claim','1',true)`;
    await tx`INSERT INTO session_turns(id,account_id,workspace_id,session_id,trigger_event_id,temporal_workflow_id,
      status,source,position,prompt,model,reasoning_effort,sandbox_backend,execution_generation,
      initiator_kind,initiator_subject_id,initiator_context,initiating_human_subject_id)
      VALUES(${turnId},${human.accountId},${human.workspaceId},${session.id},${crypto.randomUUID()},${`knowledge-${turnId}`},
        'running','user',1,'Propose Knowledge','test-model','medium','none',1,'subject',${subjectId},'{}',${subjectId})`;
    await tx`UPDATE sessions SET active_turn_id=${turnId},status='running' WHERE id=${session.id}`;
    await tx`UPDATE session_turns SET active_attempt_id=${attemptId} WHERE id=${turnId}`;
    await tx`INSERT INTO session_turn_attempts(id,account_id,workspace_id,session_id,turn_id,execution_generation,state,
      temporal_workflow_id,temporal_workflow_run_id,temporal_activity_id,verified_control_revision,mcp_approval_policies)
      VALUES(${attemptId},${human.accountId},${human.workspaceId},${session.id},${turnId},1,'running',${`knowledge-${turnId}`},
        ${`run-${attemptId}`},${`activity-${attemptId}`},0,'{}')`;
  });
  return {
    accountId: human.accountId,
    workspaceId: human.workspaceId,
    actor: { kind: "agent", sessionId: session.id, turnId, attemptId, executionGeneration: 1 },
  };
}

async function save(
  context: KnowledgeContext,
  title: string,
  content: string,
  options: {
    scope?: "workspace" | "personal" | "organization";
    kind?: "fact" | "note";
    evidence?: boolean;
  } = {},
) {
  return saveKnowledgeEntry(client.db, context, {
    operationId: crypto.randomUUID(),
    entryId: crypto.randomUUID(),
    expectedVersion: 0,
    scope: options.scope ?? "workspace",
    entry: options.evidence
      ? {
          kind: "source",
          title,
          content,
          source: { kind: "manual", purpose: "evidence" },
        }
      : { kind: options.kind ?? "fact", title, content },
  });
}

async function saveMany(context: KnowledgeContext, count: number, content: (n: number) => string) {
  for (let start = 0; start < count; start += 8) {
    await Promise.all(
      Array.from({ length: Math.min(8, count - start) }, (_, offset) =>
        save(context, `Filler ${start + offset}`, content(start + offset)),
      ),
    );
  }
}

async function keyword(
  context: KnowledgeContext,
  query: string,
  extra: { limit?: number; cursor?: string; view?: "needs_review"; includeEvidence?: boolean } = {},
) {
  return listKnowledgeEntries(client.db, context, { query, mode: "keyword", ...extra });
}

const ids = (page: { entries: { id: string }[] }) => page.entries.map((entry) => entry.id);

test("the keyword index has no pending list for searches to scan", async () => {
  const [index] = await shared.admin`SELECT reloptions FROM pg_class
    WHERE oid='knowledge_entry_search_vector_idx'::regclass`;
  expect(index!.reloptions).toContain("fastupdate=off");
}, 180_000);

test("a multi-word query matches entries holding any of its words, more words first", async () => {
  const reader = await workspace(await organization());
  const both = await save(reader, "Release checklist", "Deploy the pipeline after review.");
  const pipeline = await save(reader, "Build notes", "The pipeline runs nightly.");
  const deploy = await save(reader, "Rollback", "How to deploy an older build.");
  await save(reader, "Lunch", "Pizza on Fridays.");

  const found = await keyword(reader, "deploy pipeline");
  // Every word used to be required: only the first entry matched.
  expect(ids(found).sort()).toEqual([both.entryId, pipeline.entryId, deploy.entryId].sort());
  expect(ids(found)[0]).toBe(both.entryId);
  for (const entry of found.entries) {
    expect(entry.score).toBeGreaterThan(0);
    expect(entry.score).toBeLessThan(1);
  }
}, 180_000);

test("rarer words rank above common ones, and an all-words match above both", async () => {
  const reader = await workspace(await organization());
  // "invoice" is in ten entries, "zebra" in two, each once in the text.
  const zebra = await save(reader, "Animals", "A zebra at the zoo.");
  const invoice = await save(reader, "Billing", "Send the invoice monthly.");
  const whole = await save(reader, "Odd", "The zebra invoice was paid.");
  for (let n = 0; n < 8; n += 1) await save(reader, `Billing ${n}`, `Invoice number ${n}.`);

  const found = await keyword(reader, "zebra invoice");
  expect(ids(found).slice(0, 2)).toEqual([whole.entryId, zebra.entryId]);
  expect(ids(found)).toContain(invoice.entryId);
  expect(found.entries).toHaveLength(11);
  const score = (id: string) => found.entries.find((entry) => entry.id === id)!.score!;
  expect(score(zebra.entryId)).toBeGreaterThan(score(invoice.entryId));
}, 180_000);

test("a quoted phrase ranks first but is not required; excluded words still exclude", async () => {
  const reader = await workspace(await organization());
  const phrase = await save(reader, "Changelog", "Read the release notes before upgrading.");
  const apart = await save(reader, "Notes", "Notes from the planning meeting about the release.");
  const one = await save(reader, "Release", "The release is on Monday.");
  const staging = await save(reader, "Staging", "The release goes to staging first.");

  const quoted = await keyword(reader, '"release notes"');
  expect(ids(quoted)[0]).toBe(phrase.entryId);
  expect(ids(quoted)).toContain(apart.entryId);
  expect(ids(quoted)).toContain(one.entryId);

  const excluded = await keyword(reader, "release -staging");
  expect(ids(excluded)).not.toContain(staging.entryId);
  expect(ids(excluded).sort()).toEqual([phrase.entryId, apart.entryId, one.entryId].sort());

  // A query that only excludes, or holds no word at all, finds nothing.
  expect(ids(await keyword(reader, "-release"))).toEqual([]);
  expect(ids(await keyword(reader, "!!! ???"))).toEqual([]);
}, 180_000);

test("one-character words count only when the query has nothing longer", async () => {
  const reader = await workspace(await organization());
  const runtime = await save(reader, "Runtime", "The runtime is written in C and Go.");
  await save(reader, "Letters", "Plan A and plan B.");
  // 'c' alone would match the second entry through "a"... it does not: 'a' and
  // 'c' are dropped next to "runtime".
  expect(ids(await keyword(reader, "a c runtime"))).toEqual([runtime.entryId]);
  expect(ids(await keyword(reader, "c"))).toEqual([runtime.entryId]);
}, 180_000);

test("a common word does not make a candidate but still ranks; common is per reader", async () => {
  const accountId = await organization();
  const crowded = await workspace(accountId);
  const quiet = await workspace(accountId);
  // 1,000 entries the crowded reader can see hold "ubiquitous" and "frequent".
  await saveMany(crowded, 1_000, (n) => `ubiquitous frequent filler${n}`);
  const both = await save(crowded, "Both", "ubiquitous zebra");
  const rare = await save(crowded, "Rare", "zebra only");
  const allCommon = await save(crowded, "All common", "ubiquitous frequent and more");

  const found = await keyword(crowded, "ubiquitous zebra");
  // Entries that hold only the common word are not candidates.
  expect(ids(found)).toEqual([both.entryId, rare.entryId]);

  // Only common words: entries holding all of them, which is most of the
  // 1,000, so the page is full and continues; one holding a single one is not.
  const common = await keyword(crowded, "ubiquitous frequent", { limit: 50 });
  expect(common.entries).toHaveLength(50);
  expect(common.nextCursor).not.toBeNull();
  expect(ids(common)).not.toContain(both.entryId);
  expect(ids(await keyword(crowded, "frequent and"))).toContain(allCommon.entryId);

  // The other workspace's reader sees none of those 1,000 entries, so for them
  // "ubiquitous" is not common and an entry holding only it is a candidate.
  const quietOnly = await save(quiet, "Quiet", "ubiquitous here too");
  const quietRare = await save(quiet, "Quiet rare", "zebra here");
  expect(ids(await keyword(quiet, "ubiquitous zebra")).sort()).toEqual(
    [quietOnly.entryId, quietRare.entryId].sort(),
  );
}, 600_000);

test("access rules still decide what any word can find", async () => {
  const accountId = await organization();
  const reader = await workspace(accountId);
  const other = await workspace(accountId);
  const visible = await save(reader, "Visible", "kumquat harvest");
  await save(other, "Other workspace", "kumquat harvest elsewhere");
  await save(
    { ...reader, actor: { ...reader.actor, subjectId: `user:${crypto.randomUUID()}` } },
    "Someone else's",
    "kumquat private harvest",
    { scope: "personal" },
  );
  const evidence = await save(reader, "Evidence", "kumquat invoice", { evidence: true });
  const mine = await save(reader, "Mine", "kumquat diary", { scope: "personal" });

  expect(ids(await keyword(reader, "kumquat harvest")).sort()).toEqual(
    [visible.entryId, mine.entryId].sort(),
  );
  // Evidence is found only when asked for.
  expect(ids(await keyword(reader, "kumquat invoice", { includeEvidence: true }))).toContain(
    evidence.entryId,
  );
  expect(ids(await keyword(reader, "invoice"))).toEqual([]);

  // A pending revision is found in the review view, never in the published one.
  const agent = await reviewFirstAgent(reader);
  const pending = await save(agent, "Proposal", "kumquat proposal");
  expect(pending.outcome).toBe("pending");
  expect(ids(await keyword(reader, "proposal"))).toEqual([]);
  expect(ids(await keyword(agent, "proposal kumquat", { view: "needs_review" }))).toEqual([
    pending.entryId,
  ]);
  await reviewKnowledgeEntry(client.db, reader, {
    operationId: crypto.randomUUID(),
    entryId: pending.entryId,
    revisionId: pending.revisionId,
    expectedVersion: pending.version,
    decision: "approve",
  });
  expect(ids(await keyword(reader, "proposal"))).toEqual([pending.entryId]);
}, 180_000);

test("pages follow one order with no entry repeated or skipped", async () => {
  const reader = await workspace(await organization());
  const words = ["amber", "basalt", "cobalt", "dune"];
  for (let n = 0; n < 15; n += 1) {
    const held = words.filter((_, index) => (n + 1) & (1 << index));
    await save(reader, `Stone ${n}`, `${held.join(" ")} stone ${n}`);
  }
  const query = "amber basalt cobalt dune";
  const whole = await keyword(reader, query, { limit: 50 });
  expect(whole.entries).toHaveLength(15);
  expect(whole.nextCursor).toBeNull();
  const scores = whole.entries.map((entry) => entry.score!);
  expect(scores).toEqual([...scores].sort((a, b) => b - a));

  const paged: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await keyword(reader, query, { limit: 4, ...(cursor ? { cursor } : {}) });
    paged.push(...ids(page));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  expect(paged).toEqual(ids(whole));
}, 180_000);

test("hybrid search keeps its own keyword match: every word of the query", async () => {
  const reader = await workspace(await organization());
  const both = await save(reader, "Both", "deploy pipeline");
  await save(reader, "One", "pipeline only");
  // No vectors are indexed, so only the keyword rank can find an entry, and
  // hybrid's rank is unchanged: the query as written (both words).
  const hybrid = await listKnowledgeEntries(
    client.db,
    reader,
    { query: "deploy pipeline", mode: "hybrid" },
    { model: "test", values: [1, 0, 0] },
  );
  expect(ids(hybrid)).toEqual([both.entryId]);
}, 180_000);

test("the passage holding more, and rarer, words is the excerpt", async () => {
  const reader = await workspace(await organization());
  const passages = [
    "The release schedule is fixed. ",
    "Ordinary words fill this part. ",
    "A zebra crossing near the office. ",
  ];
  const content = passages.join("");
  const saved = await save(reader, "Office guide", content);
  // "release" is in three more entries than "zebra".
  for (let n = 0; n < 3; n += 1) await save(reader, `Release ${n}`, `release ${n}`);
  const claims = await claimKnowledgeIndexJobs(client.db, {
    model: "keyword-any-word",
    dimensions: 3,
    limit: 20,
  });
  const claim = claims.find((item) => item.revisionId === saved.revisionId)!;
  let start = 0;
  await appendKnowledgeIndexChunks(
    client.db,
    claim,
    0,
    passages.map((text, index) => {
      const chunk = {
        index,
        field: "content" as const,
        start,
        end: start + text.length,
        text,
        embedding: [1, 0, 0],
      };
      start += text.length;
      return chunk;
    }),
  );
  await completeKnowledgeIndexJob(client.db, claim, passages.length);

  const one = await listKnowledgeEntries(
    client.db,
    reader,
    { query: "release zebra", mode: "keyword", limit: 10 },
    undefined,
  );
  const entry = one.entries.find((item) => item.id === saved.entryId)!;
  // Neither passage holds both words; the one with the rarer word leads.
  expect(entry.excerpts.map((excerpt) => excerpt.text)).toEqual([passages[2]!]);
  const several = await listKnowledgeEntries(
    client.db,
    reader,
    { query: "release zebra", mode: "keyword", limit: 10 },
    undefined,
    { passages: KNOWLEDGE_SEARCH_MAX_PASSAGES },
  );
  expect(
    several.entries.find((item) => item.id === saved.entryId)!.excerpts.map((e) => e.text),
  ).toEqual([passages[2]!, passages[0]!]);
}, 180_000);

test("negated words and phrases exclude exactly what they name, where they stand", async () => {
  const reader = await workspace(await organization());
  const notes = await save(reader, "Notes", "release staging notes");
  const environment = await save(reader, "Environment", "release to the staging environment");
  const plain = await save(reader, "Plain", "release on Monday");
  const both = await save(reader, "Both", "release staging on monday");

  // The negated phrase excludes the phrase, not each of its words.
  expect(ids(await keyword(reader, 'release -"staging environment"')).sort()).toEqual(
    [notes.entryId, plain.entryId, both.entryId].sort(),
  );
  // A word both asked for and excluded finds nothing, as the query as written.
  expect(ids(await keyword(reader, "release -release"))).toEqual([]);
  // websearch reads this as (release & !staging) | !monday: a row is excluded
  // only when it holds both staging and monday.
  expect(ids(await keyword(reader, "release -staging or -monday")).sort()).toEqual(
    [notes.entryId, environment.entryId, plain.entryId].sort(),
  );
}, 180_000);

test("an exact phrase ranks above any partial match, however often its words repeat", async () => {
  const reader = await workspace(await organization());
  // A keyword row holds the title and then the title and content again, so
  // the title must not end with "release" for the other entry to miss the
  // phrase.
  const phrase = await save(reader, "Upgrade guide", "Read the release notes before upgrading.");
  const repeated = await save(
    reader,
    "Notes notes notes on the release release release schedule",
    "Unrelated text.",
  );
  const found = await keyword(reader, '"release notes"');
  expect(ids(found)).toEqual([phrase.entryId, repeated.entryId]);
  const [first, second] = found.entries;
  expect(first!.score).toBeGreaterThanOrEqual(0.5);
  expect(second!.score).toBeLessThan(0.5);
}, 180_000);

test("common is counted in entries, not keyword rows or revisions", async () => {
  const reader = await workspace(await organization());
  // 600 handbooks of two keyword rows each, both holding "larkspur": 1,200
  // rows but 600 entries, below the 1,000 entries that make a word common.
  const filler = "handbook ".repeat(1_700);
  await saveMany(reader, 600, (n) => `larkspur ${n} ${filler} larkspur`);
  const [rows] = await shared.admin`SELECT count(*)::int AS n FROM knowledge_entry_search
    WHERE account_id=${reader.accountId} AND search_vector@@'larkspur'::tsquery`;
  expect(rows!.n).toBeGreaterThanOrEqual(1_200);
  const zircon = await save(reader, "Zircon", "zircon only");
  const found = await keyword(reader, "larkspur zircon", { limit: 50 });
  expect(ids(found)[0]).toBe(zircon.entryId);
  expect(found.entries).toHaveLength(50);
  expect(found.nextCursor).not.toBeNull();
}, 900_000);

test("entries the reader cannot read never change what their words match", async () => {
  const accountId = await organization();
  const crowded = await workspace(accountId);
  // 1,000 entries holding "heliotrope" that this reader cannot read in the
  // published view: 500 supporting evidence sources and 500 proposals waiting
  // for review.
  for (let start = 0; start < 500; start += 8)
    await Promise.all(
      Array.from({ length: Math.min(8, 500 - start) }, (_, offset) =>
        save(crowded, `Evidence ${start + offset}`, `heliotrope evidence ${start + offset}`, {
          evidence: true,
        }),
      ),
    );
  const agent = await reviewFirstAgent(crowded);
  for (let n = 0; n < 500; n += 1) {
    const proposal = await save(agent, `Proposal ${n}`, `heliotrope proposal ${n}`);
    expect(proposal.outcome).toBe("pending");
  }
  const garden = await save(crowded, "Garden", "heliotrope garden");
  const stone = await save(crowded, "Stone", "zircon stone");

  const control = await workspace(await organization());
  const controlGarden = await save(control, "Garden", "heliotrope garden");
  const controlStone = await save(control, "Stone", "zircon stone");

  const found = await keyword(crowded, "heliotrope zircon");
  const expected = await keyword(control, "heliotrope zircon");
  expect(ids(found).sort()).toEqual([garden.entryId, stone.entryId].sort());
  expect(ids(expected).sort()).toEqual([controlGarden.entryId, controlStone.entryId].sort());
  const name = new Map([
    [garden.entryId, "garden"],
    [stone.entryId, "stone"],
    [controlGarden.entryId, "garden"],
    [controlStone.entryId, "stone"],
  ]);
  const scored = (page: typeof found) =>
    page.entries.map((entry) => [name.get(entry.id), entry.score]).sort();
  expect(scored(found)).toEqual(scored(expected));
}, 900_000);

test("a cursor from the earlier keyword ranking asks for a refresh", async () => {
  const reader = await workspace(await organization());
  for (const title of ["Basalt one", "Basalt two", "Basalt three"])
    await save(reader, title, "basalt cobalt");
  const input = { query: "basalt cobalt", mode: "keyword" as const, limit: 1 };
  const first = await listKnowledgeEntries(client.db, reader, input);
  const decoded = JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString("utf8"));
  // The query hash a binary from before any-word matching computed.
  const { cursor: _cursor, ...request } = KnowledgeEntryListRequest.parse(input);
  const earlier = createHash("sha256")
    .update(JSON.stringify({ context: reader, request, order: "updated", embeddingModel: null }))
    .digest("hex");
  expect(decoded.queryHash).not.toBe(earlier);
  const stale = Buffer.from(JSON.stringify({ ...decoded, queryHash: earlier })).toString(
    "base64url",
  );
  await expect(
    listKnowledgeEntries(client.db, reader, { ...input, cursor: stale }),
  ).rejects.toThrow("This search changed");
  // The current cursor continues.
  const second = await listKnowledgeEntries(client.db, reader, {
    ...input,
    cursor: first.nextCursor!,
  });
  expect(second.entries).toHaveLength(1);
  expect(ids(second)).not.toContain(first.entries[0]!.id);
}, 180_000);

test("an entry keeps its excerpt on its own page after tied entries", async () => {
  const reader = await workspace(await organization());
  const tied = [];
  for (const title of ["Tied one", "Tied two", "Tied three"])
    tied.push(await save(reader, title, "basalt cobalt layers"));
  const lower = await save(reader, "Lower", "basalt only");
  const entries = [...tied, lower];
  // Other tests in this file leave index jobs queued; claim until ours are in.
  const claims: Awaited<ReturnType<typeof claimKnowledgeIndexJobs>> = [];
  for (let round = 0; round < 500; round += 1) {
    if (entries.every((saved) => claims.some((item) => item.revisionId === saved.revisionId)))
      break;
    claims.push(
      ...(await claimKnowledgeIndexJobs(client.db, {
        model: "keyword-any-word",
        dimensions: 3,
        limit: 20,
      })),
    );
  }
  for (const saved of entries) {
    const claim = claims.find((item) => item.revisionId === saved.revisionId)!;
    const text = saved === lower ? "basalt only" : "basalt cobalt layers";
    await appendKnowledgeIndexChunks(client.db, claim, 0, [
      { index: 0, field: "content", start: 0, end: text.length, text, embedding: [1, 0, 0] },
    ]);
    await completeKnowledgeIndexJob(client.db, claim, 1);
  }
  const whole = await keyword(reader, "basalt cobalt", { limit: 10 });
  expect(whole.entries.at(-1)!.id).toBe(lower.entryId);
  const excerpts = new Map(whole.entries.map((entry) => [entry.id, entry.excerpts]));
  let cursor: string | undefined;
  const seen: string[] = [];
  do {
    const page = await keyword(reader, "basalt cobalt", {
      limit: 1,
      ...(cursor ? { cursor } : {}),
    });
    for (const entry of page.entries) {
      seen.push(entry.id);
      expect(entry.excerpts).toEqual(excerpts.get(entry.id)!);
      expect(entry.excerpts.length).toBeGreaterThan(0);
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  expect(seen).toEqual(ids(whole));
}, 180_000);

test("later pages keep the first page's word weights while others write", async () => {
  const reader = await workspace(await organization());
  // "quartz" is rarer than "mica", so quartz entries rank first.
  const quartz = [];
  for (let n = 0; n < 3; n += 1)
    quartz.push(await save(reader, `Quartz ${n}`, `A quartz sample ${n}.`));
  const mica = [];
  for (let n = 0; n < 5; n += 1) mica.push(await save(reader, `Mica ${n}`, `A mica sample ${n}.`));
  const query = "quartz mica";
  const first = await keyword(reader, query, { limit: 1 });
  expect(ids(first)).toHaveLength(1);
  expect(quartz.map((entry) => entry.entryId)).toContain(ids(first)[0]!);
  const frozen = JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString("utf8"));
  expect(frozen.keywordFrozen).toEqual({ common: [false, false], df: [3, 5] });

  // Others write between pages: ten more quartz entries make quartz the more
  // common word, and one mica entry is archived. Scored with live counts, the
  // remaining mica entries would now rank above the cursor and be skipped.
  for (let n = 0; n < 10; n += 1) await save(reader, `New quartz ${n}`, `Fresh quartz ${n}.`);
  const archived = mica[4]!;
  await archiveKnowledgeEntry(client.db, reader, {
    operationId: crypto.randomUUID(),
    entryId: archived.entryId,
    expectedVersion: archived.version,
  });
  const live = await keyword(reader, query, { limit: 50 });
  const liveScore = (id: string) => live.entries.find((entry) => entry.id === id)!.score!;
  expect(liveScore(mica[0]!.entryId)).toBeGreaterThan(first.entries[0]!.score!);

  const paged = [...ids(first)];
  let cursor = first.nextCursor ?? undefined;
  for (let page = 0; cursor && page < 40; page += 1) {
    const next = await keyword(reader, query, { limit: 1, cursor });
    paged.push(...ids(next));
    cursor = next.nextCursor ?? undefined;
  }
  expect(cursor).toBeUndefined();
  // No entry twice, and every entry nobody changed exactly once, in order.
  expect(new Set(paged).size).toBe(paged.length);
  const unchanged = [...quartz, ...mica.slice(0, 4)].map((entry) => entry.entryId);
  expect(paged.filter((id) => unchanged.includes(id)).sort()).toEqual([...unchanged].sort());
  expect(paged).not.toContain(archived.entryId);
  const order = paged.filter((id) => unchanged.includes(id));
  expect(order.slice(0, 3).sort()).toEqual(quartz.map((entry) => entry.entryId).sort());

  // Counts that do not fit the query are refused, not used.
  const forged = Buffer.from(
    JSON.stringify({ ...frozen, keywordFrozen: { common: [false], df: [3] } }),
  ).toString("base64url");
  await expect(keyword(reader, query, { limit: 1, cursor: forged })).rejects.toThrow(
    "This search changed",
  );
}, 180_000);

test("the longest valid query pages with cursors the list request accepts", async () => {
  const reader = await workspace(await organization());
  // Five long words the entries hold, then as many distinct six-letter words
  // as fit in the 4,096 characters a list request accepts.
  const held = [
    "chalcedonyone",
    "chalcedonytwo",
    "chalcedonysix",
    "chalcedonyten",
    "chalcedonyzed",
  ];
  const filler = (n: number) =>
    `w${Array.from({ length: 5 }, (_, d) => String.fromCharCode(97 + (Math.floor(n / 26 ** d) % 26))).join("")}`;
  let query = held.join(" ");
  let words = 0;
  while (query.length + 7 <= 4096) query += ` ${filler(words++)}`;
  expect(query.length).toBeGreaterThan(4080);
  expect(words).toBeGreaterThan(520);
  // Words past the 32 longest neither find nor rank an entry.
  const ignored = await save(reader, "Past the cap", `Only ${filler(words - 1)} here.`);
  const entries = [];
  for (let n = 0; n < 7; n += 1)
    entries.push(
      await save(
        reader,
        `Agate ${n}`,
        `${held.slice(0, (n % held.length) + 1).join(" ")} ${filler(n)}.`,
      ),
    );

  const paged: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    // Every request, cursor included, goes through the public request schema.
    const request = KnowledgeEntryListRequest.parse({
      query,
      mode: "keyword",
      limit: 2,
      ...(cursor ? { cursor } : {}),
    });
    const page = await listKnowledgeEntries(client.db, reader, request);
    paged.push(...ids(page));
    cursor = page.nextCursor ?? undefined;
    if (cursor) {
      expect(cursor.length).toBeLessThanOrEqual(2048);
      const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
      expect(decoded.keywordFrozen.df).toHaveLength(32);
      expect(decoded.keywordFrozen.common).toHaveLength(32);
    }
    pages += 1;
  } while (cursor && pages < 10);
  expect(cursor).toBeUndefined();
  expect(pages).toBeGreaterThanOrEqual(3);
  expect(new Set(paged).size).toBe(paged.length);
  expect([...paged].sort()).toEqual(entries.map((entry) => entry.entryId).sort());
  expect(paged).not.toContain(ignored.entryId);
}, 180_000);
