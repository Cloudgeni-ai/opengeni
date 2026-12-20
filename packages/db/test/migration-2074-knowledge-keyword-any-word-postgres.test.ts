import { afterAll, beforeAll, expect, test } from "bun:test";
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
import { reviewKnowledgeEntry, saveAgentLearningSettings } from "../src/knowledge-entries";

// Migration 2074: keyword mode finds candidates through the GIN index and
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
