import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import type { Settings } from "@opengeni/config";
import { createDb, saveKnowledgeEntry, type KnowledgeContext } from "@opengeni/db";
import {
  knowledgeIndexChunks,
  OpenAIEmbeddingProvider,
  type DocumentEmbedOptions,
  type DocumentServices,
} from "@opengeni/documents";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  createKnowledgeIndexingActivities,
  knowledgeIndexAllowance,
  knowledgeIndexPacing,
  type KnowledgeIndexingActivityOptions,
} from "../src/activities/knowledge-indexing";
import type { ControlActivityServices } from "../src/activities/types";
import { KNOWLEDGE_INDEX_HARD_STOP_MS } from "@opengeni/core/workflow-activity-options";

// A pass that keeps working: rounds, the time budget, the chunk rate and the
// reasons a pass stops early. knowledge-indexing-postgres.test.ts steps through
// the per-batch gates one round at a time.

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
const fixtureAccounts: string[] = [];
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("knowledge-index-pass");
  if (!acquired) throw new Error("Knowledge indexing verification requires PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 6 });
}, 900_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);
// Deleting a fixture organization cascades through every table it touched; on
// a loaded machine that outlasts the 5-second default hook timeout.
afterEach(async () => {
  for (const accountId of fixtureAccounts.splice(0)) {
    await shared.admin`DELETE FROM managed_accounts WHERE id=${accountId}`;
  }
}, 60_000);

type Metric = { name: string; labels?: Record<string, string>; amount?: number; value?: number };

async function organization(name: string): Promise<KnowledgeContext> {
  const accountId = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  fixtureAccounts.push(accountId);
  await shared.admin`INSERT INTO managed_accounts(id,name) VALUES(${accountId},${name})`;
  await shared.admin`INSERT INTO workspaces(id,account_id,name) VALUES(${workspaceId},${accountId},${name})`;
  return {
    accountId,
    workspaceId,
    actor: {
      kind: "human",
      principalKind: "human_session",
      subjectId: `user:${accountId}`,
      writeScopes: ["workspace"],
      settingsScopes: ["workspace"],
      review: true,
    },
  };
}

async function entry(context: KnowledgeContext, title: string, content: string) {
  const saved = await saveKnowledgeEntry(client.db, context, {
    operationId: crypto.randomUUID(),
    entryId: crypto.randomUUID(),
    expectedVersion: 0,
    scope: "workspace",
    entry: { kind: "fact", title, content },
  });
  return { ...saved, chunks: [...knowledgeIndexChunks({ title, content })].length };
}

/** A document of several embedding requests at the sizes these tests use. */
const LONG = "Delivery terms for the northern depot are reviewed each quarter. ".repeat(600);

function harness(
  settings: Partial<Settings>,
  options: {
    embedMany?: (texts: string[], sent?: DocumentEmbedOptions) => Promise<number[][]>;
    /** A whole embedder in place of the recording one. */
    embedder?: DocumentServices["embedder"];
    /** Runs right after each claim of a round, before any of its jobs is read. */
    afterClaim?: () => void;
    /** Runs when the pass has stored a round's batches, before it decides on the next round. */
    afterRoundStored?: () => void;
    activity?: KnowledgeIndexingActivityOptions;
  } = {},
) {
  const requests: number[] = [];
  const metrics: Metric[] = [];
  const warnings: Array<Record<string, unknown>> = [];
  const embedder: DocumentServices["embedder"] = options.embedder ?? {
    model: "knowledge-index-pass-test",
    dimensions: 3,
    embedQuery: async () => [1, 0, 0],
    embedMany: async (texts, sent) => {
      requests.push(texts.length);
      return options.embedMany ? await options.embedMany(texts, sent) : texts.map(() => [1, 0, 0]);
    },
  };
  const worker = createKnowledgeIndexingActivities(
    async () =>
      ({
        db: client.db,
        settings: { billingMode: "none", usageLimitsMode: "none", ...settings } as Settings,
        observability: {
          warn: (_message: string, fields: Record<string, unknown>) => warnings.push(fields),
          incrementCounter: (metric: Metric) => {
            metrics.push(metric);
            // The pass counts a round's stored chunks as soon as the round returns.
            if (metric.name === "opengeni_knowledge_index_chunks_embedded_total")
              options.afterRoundStored?.();
          },
          setGauge: (metric: Metric) => {
            metrics.push(metric);
            // The pass reports the backlog age once per claim, straight after it.
            if (metric.name === "opengeni_knowledge_index_oldest_due_wait_seconds")
              options.afterClaim?.();
          },
        },
      }) as unknown as ControlActivityServices,
    async () => ({ embedder }) as DocumentServices,
    options.activity,
  );
  const counter = (name: string, labels?: Record<string, string>) =>
    metrics
      .filter(
        (metric) =>
          metric.name === name &&
          Object.entries(labels ?? {}).every(([key, value]) => metric.labels?.[key] === value),
      )
      .reduce((sum, metric) => sum + (metric.amount ?? 1), 0);
  const ended = () =>
    metrics
      .filter((metric) => metric.name === "opengeni_knowledge_index_passes_total")
      .map((metric) => metric.labels?.ended);
  return { worker, requests, metrics, warnings, counter, ended };
}

async function job(revisionId: string) {
  const [row] = await shared.admin<
    Array<{ state: string; next_index: number; attempts: number; due: boolean; vectors: number }>
  >`
    SELECT j.state,j.next_index,j.attempts,j.next_attempt_at<=clock_timestamp() AS due,
      (SELECT count(*)::int FROM knowledge_entry_vectors v WHERE v.revision_id=j.revision_id) AS vectors
    FROM knowledge_index_jobs j WHERE j.revision_id=${revisionId}`;
  return row!;
}

test("one pass finishes a document of several embedding requests and stops when nothing is due", async () => {
  const context = await organization("Pass drains");
  const saved = await entry(context, "Depot terms", LONG);
  expect(saved.chunks).toBeGreaterThan(24);
  const { worker, requests, counter, ended, metrics } = harness({
    knowledgeIndexChunksPerRequest: 8,
    knowledgeIndexMaxChunksPerMinute: 0,
  });
  const result = await worker.indexKnowledge();
  const batches = Math.ceil(saved.chunks / 8);
  expect(result).toEqual({ completed: 1, advanced: batches - 1, deferred: 0, unavailable: 0 });
  // Every request is at most the configured size, and none repeats a chunk.
  expect(requests).toHaveLength(batches);
  expect(Math.max(...requests)).toBe(8);
  expect(requests.reduce((sum, size) => sum + size, 0)).toBe(saved.chunks);
  expect(await job(saved.revisionId)).toMatchObject({
    state: "ready",
    next_index: saved.chunks,
    vectors: saved.chunks,
  });
  // Usage is metered once per stored batch.
  const [usage] = await shared.admin<Array<{ events: number; chunks: number }>>`
    SELECT count(*)::int AS events, coalesce(sum(quantity),0)::int AS chunks FROM usage_events
    WHERE workspace_id=${context.workspaceId} AND event_type='document.indexed'`;
  expect(usage).toEqual({ events: batches, chunks: saved.chunks });
  expect(counter("opengeni_knowledge_index_chunks_embedded_total")).toBe(saved.chunks);
  expect(counter("opengeni_knowledge_index_jobs_total", { outcome: "completed" })).toBe(1);
  expect(counter("opengeni_knowledge_index_jobs_total", { outcome: "advanced" })).toBe(batches - 1);
  expect(ended()).toEqual(["drained"]);
  // The last claim found nothing due, so the backlog age ends at zero.
  const waits = metrics.filter(
    (metric) => metric.name === "opengeni_knowledge_index_oldest_due_wait_seconds",
  );
  expect(waits).toHaveLength(batches + 1);
  expect(waits.at(-1)?.value).toBe(0);
  // No tenant, entry or model reaches a label.
  for (const metric of metrics) {
    for (const key of Object.keys(metric.labels ?? {})) expect(["outcome", "ended"]).toContain(key);
  }
}, 180_000);

test("a round serves every organization before one organization's backlog continues", async () => {
  const large = await organization("Large import");
  const small = await organization("One note");
  const imported = [];
  for (let index = 0; index < 5; index += 1)
    imported.push(await entry(large, `Imported ${index}`, `Imported note ${index}`));
  const note = await entry(small, "Single note", "The only note of this organization.");
  // The import has been due for a while; the single note arrived just now.
  await shared.admin`UPDATE knowledge_index_jobs SET next_attempt_at=now()-interval '10 minutes'
    WHERE account_id=${large.accountId}`;
  const { worker } = harness({
    knowledgeIndexJobsPerRound: 2,
    knowledgeIndexPassBudgetMs: 0,
    // A raised cap keeps the real-clock wait before the one round short.
    knowledgeIndexMaxChunksPerMinute: 1_000,
  });
  expect(await worker.indexKnowledge()).toMatchObject({ completed: 2 });
  expect((await job(note.revisionId)).state).toBe("ready");
  const ready = await Promise.all(imported.map(async (saved) => await job(saved.revisionId)));
  expect(ready.filter((row) => row.state === "ready")).toHaveLength(1);
}, 180_000);

test("the chunk rate spaces every round, the first included, and ends a pass with work still due", async () => {
  const context = await organization("Paced pass");
  const saved = await entry(context, "Depot terms", LONG);
  let clock = 1_000_000;
  const sleeps: number[] = [];
  const { worker, requests, ended } = harness(
    {
      knowledgeIndexJobsPerRound: 1,
      knowledgeIndexChunksPerRequest: 8,
      // 8 chunks per second: a round of 8 chunks is allowed once per second.
      knowledgeIndexMaxChunksPerMinute: 480,
      knowledgeIndexPassBudgetMs: 3_500,
    },
    {
      activity: {
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
      },
    },
  );
  const result = await worker.indexKnowledge();
  // The pass starts with no allowance, so rounds start at 1 s, 2 s and 3 s; a
  // fourth could not start before 4 s, which is past the 3.5 s budget, so the
  // pass ends without waiting for it.
  expect(requests).toEqual([8, 8, 8]);
  expect(sleeps).toEqual([1_000, 1_000, 1_000]);
  expect(result).toEqual({ completed: 0, advanced: 3, deferred: 0, unavailable: 0 });
  expect(ended()).toEqual(["rate_limit"]);
  // The job waits in the queue, due now, with no lease and no failure counted.
  expect(await job(saved.revisionId)).toMatchObject({
    state: "pending",
    next_index: 24,
    attempts: 0,
    due: true,
    vectors: 24,
  });
  // The next pass continues from the checkpoint.
  const next = harness({ knowledgeIndexChunksPerRequest: 64, knowledgeIndexMaxChunksPerMinute: 0 });
  expect((await next.worker.indexKnowledge()).completed).toBe(1);
  expect(next.requests.reduce((sum, size) => sum + size, 0)).toBe(saved.chunks - 24);
}, 180_000);

// The reviewed defect: every pass began with a clean slate and sent its first
// round at once, so four 15-second ticks sent 512 chunks in a minute under a
// cap of 32. Checked with the default three-minute budget and with one round
// per pass, where a pass ends soonest.
for (const budget of [180_000, 0]) {
  test(`consecutive passes together stay under the chunk rate (pass budget ${budget} ms)`, async () => {
    const organizations = [];
    for (let index = 0; index < 4; index += 1) {
      const context = await organization(`Backlog ${index}`);
      for (let document = 0; document < 3; document += 1)
        await entry(context, `Depot terms ${document}`, LONG);
      organizations.push(context);
    }
    // Not a multiple of the cap's two-second step, like any real start time.
    let clock = 1_700_000_000_777;
    const startedAt = clock;
    const sent: Array<{ at: number; chunks: number }> = [];
    const ends: Array<string | undefined> = [];
    for (let tick = 0; tick < 4; tick += 1) {
      // One pass at a time: a tick starts a pass only once the last one ended,
      // and never sooner than 15 seconds after the previous tick.
      const tickAt = Math.max(clock, startedAt + tick * 15_000);
      clock = tickAt;
      // Default batch sizes: 4 jobs of 32 chunks.
      const pass = harness(
        { knowledgeIndexMaxChunksPerMinute: 32, knowledgeIndexPassBudgetMs: budget },
        {
          embedMany: async (texts) => {
            sent.push({ at: clock, chunks: texts.length });
            clock += 400;
            return texts.map(() => [1, 0, 0]);
          },
          activity: {
            now: () => clock,
            sleep: async (ms) => {
              clock += ms;
            },
          },
        },
      );
      await pass.worker.indexKnowledge();
      ends.push(...pass.ended());
    }
    // Four passes sent at least one round each.
    expect(sent.length).toBeGreaterThanOrEqual(16);
    // The cap splits the configured request of 32 chunks: four jobs, each an
    // organization's turn, share the 32 chunks a round may send.
    expect(Math.max(...sent.map((request) => request.chunks))).toBe(8);
    // From the first start on, no request is sent before the cap's instants
    // since then cover it and every request before it.
    let sentSoFar = 0;
    for (const request of sent) {
      sentSoFar += request.chunks;
      expect(sentSoFar).toBeLessThanOrEqual(instantsBetween(startedAt, request.at, 32));
    }
    // Any 60 seconds hold at most the cap plus the one round a pass may hold.
    for (const from of sent) {
      const window = sent
        .filter((request) => request.at >= from.at && request.at < from.at + 60_000)
        .reduce((sum, request) => sum + request.chunks, 0);
      expect(window).toBeLessThanOrEqual(32 + 32);
    }
    // Over the whole run the passes never exceed the cap.
    const total = sent.reduce((sum, request) => sum + request.chunks, 0);
    expect(total).toBeLessThanOrEqual((32 * (clock - startedAt)) / 60_000);
    // Every pass ran out of its budget with the backlog still due.
    expect(ends).toEqual(["budget", "budget", "budget", "budget"]);
  }, 180_000);
}

/** The cap's instants after `from` up to and including `to`: what it allows in that time. */
function instantsBetween(from: number, to: number, cap: number): number {
  return Math.floor((to * cap) / 60_000) - Math.floor((from * cap) / 60_000);
}

/** The most chunks sent in any 60 seconds that start at one of the requests. */
function busiestMinute(sent: Array<{ at: number; chunks: number }>): number {
  return Math.max(
    0,
    ...sent.map((from) =>
      sent
        .filter((request) => request.at >= from.at && request.at < from.at + 60_000)
        .reduce((sum, request) => sum + request.chunks, 0),
    ),
  );
}

/** A backlog of four organizations, large enough for minutes of the default rate. */
async function largeBacklog(documents: number) {
  for (let index = 0; index < 4; index += 1) {
    const context = await organization(`Large backlog ${index}`);
    for (let document = 0; document < documents; document += 1)
      await entry(context, `Depot terms ${document}`, LONG);
  }
}

/** A cap an operator raised from the default, at which these bound tests were measured. */
const RAISED_CAP = { knowledgeIndexMaxChunksPerMinute: 1_000 };

// With the default sizes and a cap of 1,000 a round is 128 chunks, so any 60
// seconds may hold 1,000 + 128 chunks. The allowance used to keep filling
// while a round was held but not yet sent, so a slow claim was followed by two
// rounds back to back: 1,152 chunks in 60 seconds.
test("a delay between a claim and its first request never bunches two rounds together", async () => {
  await largeBacklog(18);
  let clock = 1_700_000_000_123;
  let claims = 0;
  const sent: Array<{ at: number; chunks: number }> = [];
  const { worker } = harness(RAISED_CAP, {
    // The first round's jobs take as long to reach the provider as the
    // round took to earn: 7.68 seconds.
    afterClaim: () => {
      claims += 1;
      if (claims === 1) clock += 7_680;
    },
    embedMany: async (texts) => {
      sent.push({ at: clock, chunks: texts.length });
      clock += 20;
      return texts.map(() => [1, 0, 0]);
    },
    activity: {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  });
  await worker.indexKnowledge();
  const total = sent.reduce((sum, request) => sum + request.chunks, 0);
  // Minutes of work at the full rate, so the bound is really approached.
  expect(total).toBeGreaterThan(2_000);
  expect(busiestMinute(sent)).toBeGreaterThan(1_000);
  expect(busiestMinute(sent)).toBeLessThanOrEqual(1_000 + 128);
}, 180_000);

test("delays before later requests, between rounds or inside one, keep every 60 seconds within the bound", async () => {
  await largeBacklog(18);
  let clock = 1_700_000_300_457;
  let claims = 0;
  let requestsOfRound = 0;
  const sent: Array<{ at: number; chunks: number }> = [];
  const afterClaimDelays = new Map([
    [2, 20_000],
    [4, 3_000],
    [5, 45_000],
    [9, 7_680],
    [10, 7_680],
  ]);
  // Round to [request of that round, how long the request before it took].
  const slowRequests = new Map([
    [3, [1, 10_000]],
    [6, [2, 30_000]],
    [7, [3, 7_700]],
    [8, [1, 61_000]],
  ]);
  // Three passes one after the other, as the maintenance ticks start them.
  for (let pass = 0; pass < 3; pass += 1) {
    const { worker } = harness(RAISED_CAP, {
      afterClaim: () => {
        claims += 1;
        requestsOfRound = 0;
        clock += afterClaimDelays.get(claims) ?? 0;
      },
      embedMany: async (texts) => {
        sent.push({ at: clock, chunks: texts.length });
        requestsOfRound += 1;
        const slow = slowRequests.get(claims);
        clock += slow && slow[0] === requestsOfRound ? slow[1]! : 20;
        return texts.map(() => [1, 0, 0]);
      },
      activity: {
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      },
    });
    await worker.indexKnowledge();
    clock += 15_000;
  }
  expect(claims).toBeGreaterThan(10);
  expect(busiestMinute(sent)).toBeLessThanOrEqual(1_000 + 128);
  // From the first start on, never more is sent than the cap's instants in the
  // time that passed.
  let total = 0;
  for (const request of sent) {
    total += request.chunks;
    expect(total).toBeLessThanOrEqual(instantsBetween(1_700_000_300_457, request.at, 1_000));
  }
}, 180_000);

test("a clock that is set back neither stalls the allowance nor empties it", () => {
  // Ten chunks a second, rounds of ten chunks.
  const pacing = knowledgeIndexPacing({
    jobsPerRound: 1,
    chunksPerRequest: 10,
    maxChunksPerMinute: 600,
  });
  const allowance = knowledgeIndexAllowance(1_000_000, pacing);
  expect(allowance.earn(1_000_500)).toBe(5);
  // Set back by a second and a half: what is held stays, nothing is earned
  // for the repeated time, and the round is half a second away, not two.
  expect(allowance.earn(999_000)).toBe(5);
  expect(allowance.roundAt()).toBe(999_500);
  expect(allowance.earn(999_499)).toBe(9);
  expect(allowance.earn(999_500)).toBe(10);
  // A round is all the pass ever holds, however long it waits.
  expect(allowance.earn(1_999_500)).toBe(10);
  allowance.send(1_999_500, 10);
  expect(allowance.earn(1_999_599)).toBe(0);
  expect(allowance.earn(1_999_600)).toBe(1);
});

test("a rate that does not divide the minute allows exactly its chunks in every 60 seconds", () => {
  const pacing = knowledgeIndexPacing({
    jobsPerRound: 1,
    chunksPerRequest: 1,
    maxChunksPerMinute: 7,
  });
  // A pass that sends a chunk the millisecond it holds one.
  const startedAt = 1_700_000_001_234;
  const allowance = knowledgeIndexAllowance(startedAt, pacing);
  const sent: Array<{ at: number; chunks: number }> = [];
  for (let now = startedAt; now < startedAt + 600_000; now = allowance.roundAt()) {
    if (allowance.earn(now) < 1) continue;
    allowance.send(now, 1);
    sent.push({ at: now, chunks: 1 });
  }
  expect(sent).toHaveLength(70);
  expect(busiestMinute(sent)).toBe(7);
});

test("an indexing request is sent once: the client does not retry a 429, and the job waits for its backoff", async () => {
  const attempts: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      attempts.push(new URL(request.url).pathname);
      return Response.json(
        { error: { message: "rate limited" } },
        { status: 429, headers: { "retry-after-ms": "1" } },
      );
    },
  });
  try {
    // The provider every remote route uses (OpenAI, Azure OpenAI and any
    // OpenAI-compatible endpoint differ only in address and sign-in).
    const embedder = new OpenAIEmbeddingProvider({
      apiKey: "test-key",
      baseURL: `http://127.0.0.1:${server.port}/v1`,
      model: "knowledge-index-retry-test",
      dimensions: 3,
    });
    const context = await organization("Rate limited");
    const saved = await entry(context, "One note", "A note of one chunk.");
    let clock = 1_800_000;
    const { worker, ended, warnings } = harness(
      // One chunk a minute: a client retry would be a second and third chunk.
      { knowledgeIndexMaxChunksPerMinute: 1 },
      {
        embedder,
        activity: {
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
        },
      },
    );
    const result = await worker.indexKnowledge();
    expect(attempts).toEqual(["/v1/embeddings"]);
    expect(result).toEqual({ completed: 0, advanced: 0, deferred: 1, unavailable: 0 });
    expect(ended()).toEqual(["provider_failure"]);
    expect(warnings[0]).toMatchObject({
      errorCode: "knowledge_index_embedding_failed",
      status: 429,
    });
    // The job is back in the queue behind its own backoff, one attempt counted.
    expect(await job(saved.revisionId)).toMatchObject({
      state: "pending",
      attempts: 1,
      due: false,
      vectors: 0,
    });
    // A search query through the same embedder keeps the client's retries.
    attempts.length = 0;
    await expect(embedder.embedQuery("depot terms")).rejects.toThrow();
    expect(attempts).toHaveLength(3);
  } finally {
    server.stop(true);
  }
}, 180_000);

test("a chunk rate below one chunk per job claims fewer jobs instead of exceeding it", async () => {
  const context = await organization("Tiny cap");
  await entry(context, "Depot terms", LONG);
  // A whole minute, so the pass starts exactly on one of the cap's instants.
  let clock = 1_800_000;
  const sleeps: number[] = [];
  const { worker, requests, ended } = harness(
    { knowledgeIndexMaxChunksPerMinute: 2, knowledgeIndexPassBudgetMs: 0 },
    {
      activity: {
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
      },
    },
  );
  await worker.indexKnowledge();
  // Two jobs of one chunk each per minute; one job is due, so one chunk goes.
  // A zero budget still runs its one round; its request waits for its own
  // chunk, the cap's next instant 30 seconds on.
  expect(requests).toEqual([1]);
  expect(sleeps).toEqual([30_000]);
  expect(ended()).toEqual(["budget"]);
}, 180_000);

test("a local embedder is not held to the chunk rate", async () => {
  const context = await organization("Local embedder");
  const saved = await entry(context, "Depot terms", LONG);
  const sleeps: number[] = [];
  const requests: number[] = [];
  const worker = createKnowledgeIndexingActivities(
    async () =>
      ({
        db: client.db,
        settings: {
          billingMode: "none",
          usageLimitsMode: "none",
          knowledgeIndexMaxChunksPerMinute: 1,
        } as Settings,
        observability: {
          warn: () => undefined,
          incrementCounter: () => undefined,
          setGauge: () => undefined,
        },
      }) as unknown as ControlActivityServices,
    async () =>
      ({
        embedder: {
          model: "knowledge-index-pass-local",
          dimensions: 3,
          local: true,
          embedQuery: async () => [1, 0, 0],
          embedMany: async (texts: string[]) => {
            requests.push(texts.length);
            return texts.map(() => [1, 0, 0]);
          },
        },
      }) as unknown as DocumentServices,
    {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
  );
  expect((await worker.indexKnowledge()).completed).toBe(1);
  expect(sleeps).toEqual([]);
  expect(Math.max(...requests)).toBe(32);
  expect(requests.reduce((sum, size) => sum + size, 0)).toBe(saved.chunks);
}, 180_000);

test("a zero time budget keeps one round per pass", async () => {
  const context = await organization("One round");
  const saved = await entry(context, "Depot terms", LONG);
  const { worker, requests, ended } = harness({
    knowledgeIndexChunksPerRequest: 8,
    knowledgeIndexPassBudgetMs: 0,
    // A raised cap keeps the real-clock wait before the one round short.
    knowledgeIndexMaxChunksPerMinute: 1_000,
  });
  expect(await worker.indexKnowledge()).toMatchObject({ advanced: 1, completed: 0 });
  expect(requests).toEqual([8]);
  expect(ended()).toEqual(["budget"]);
  expect(await job(saved.revisionId)).toMatchObject({ state: "pending", next_index: 8 });
}, 180_000);

test("a failed embedding request ends the pass and leaves retry to the job's backoff", async () => {
  const first = await organization("Provider down A");
  const second = await organization("Provider down B");
  const saved = [
    await entry(first, "First", "First organization's note."),
    await entry(second, "Second", "Second organization's note."),
    await entry(second, "Third", "Second organization's other note."),
  ];
  const secret = "provider body that must not be logged";
  const { worker, requests, warnings, ended, counter } = harness(
    { knowledgeIndexJobsPerRound: 2, knowledgeIndexMaxChunksPerMinute: 0 },
    {
      embedMany: async () => {
        throw Object.assign(new Error(secret), { status: 429 });
      },
    },
  );
  const result = await worker.indexKnowledge();
  // One round of two jobs, each of which tried once. The third job was never
  // claimed: the pass did not go on to spend its retry on a failing provider.
  expect(result).toEqual({ completed: 0, advanced: 0, deferred: 2, unavailable: 0 });
  expect(requests).toHaveLength(2);
  expect(ended()).toEqual(["provider_failure"]);
  expect(counter("opengeni_knowledge_index_chunks_embedded_total")).toBe(0);
  const rows = await Promise.all(saved.map(async (item) => await job(item.revisionId)));
  expect(rows.filter((row) => row.attempts === 1 && !row.due)).toHaveLength(2);
  expect(rows.filter((row) => row.attempts === 0 && row.due)).toHaveLength(1);
  expect(warnings).toHaveLength(2);
  expect(warnings[0]).toMatchObject({ errorCode: "knowledge_index_embedding_failed", status: 429 });
  expect(JSON.stringify(warnings)).not.toContain(secret);
}, 180_000);

test("a round that embeds nothing ends the pass instead of claiming the next waiting jobs", async () => {
  const context = await organization("Unfunded");
  const settings: Partial<Settings> = {
    billingMode: "stripe",
    usageLimitsMode: "managed",
    staticUsageLimitsJson: "{}",
    documentEmbeddingProvider: "openai",
    documentEmbeddingBillingMode: "credits",
    documentEmbeddingCreditsActivatedAt: "2026-01-01T00:00:00Z",
    documentEmbeddingRateMicrosPerMillionBytes: 1_000_000,
    knowledgeIndexJobsPerRound: 2,
    knowledgeIndexMaxChunksPerMinute: 0,
  };
  const saved = [];
  for (let index = 0; index < 5; index += 1)
    saved.push(await entry(context, `Unfunded ${index}`, `Unfunded note ${index}`));
  const { worker, requests, ended } = harness(settings);
  const result = await worker.indexKnowledge();
  // No balance: the two claimed jobs wait for funding without a provider call,
  // and the other three keep their place instead of being pushed out as well.
  expect(result).toEqual({ completed: 0, advanced: 0, deferred: 2, unavailable: 0 });
  expect(requests).toHaveLength(0);
  expect(ended()).toEqual(["no_progress"]);
  const rows = await Promise.all(saved.map(async (item) => await job(item.revisionId)));
  expect(rows.filter((row) => !row.due)).toHaveLength(2);
  expect(rows.filter((row) => row.due && row.attempts === 0)).toHaveLength(3);
}, 180_000);

test("a waiting organization does not stop the pass from serving a funded one", async () => {
  const unfunded = await organization("Unfunded organization");
  const funded = await organization("Funded organization");
  const settings: Partial<Settings> = {
    billingMode: "stripe",
    usageLimitsMode: "managed",
    staticUsageLimitsJson: "{}",
    documentEmbeddingProvider: "openai",
    documentEmbeddingBillingMode: "credits",
    documentEmbeddingCreditsActivatedAt: "2026-01-01T00:00:00Z",
    documentEmbeddingRateMicrosPerMillionBytes: 1_000_000,
    knowledgeIndexJobsPerRound: 2,
    knowledgeIndexMaxChunksPerMinute: 0,
  };
  const waiting = await entry(unfunded, "Unfunded", "A note without credits.");
  await shared.admin`INSERT INTO credit_ledger_entries(account_id,type,amount_micros,idempotency_key)
    VALUES(${funded.accountId},'grant',1000000,${`pass-funded:${funded.accountId}`})`;
  const paid = [];
  for (let index = 0; index < 3; index += 1)
    paid.push(await entry(funded, `Funded ${index}`, `Funded note ${index}`));
  // The unfunded note is the oldest due job, so it is claimed first.
  await shared.admin`UPDATE knowledge_index_jobs SET next_attempt_at=now()-interval '10 minutes'
    WHERE revision_id=${waiting.revisionId}`;
  const { worker, ended } = harness(settings);
  const result = await worker.indexKnowledge();
  expect(result).toEqual({ completed: 3, advanced: 0, deferred: 1, unavailable: 0 });
  expect(ended()).toEqual(["drained"]);
  expect(await job(waiting.revisionId)).toMatchObject({ state: "pending", vectors: 0, due: false });
  for (const item of paid) expect((await job(item.revisionId)).state).toBe("ready");
}, 180_000);

test("worker shutdown ends the pass between rounds without holding a lease", async () => {
  const context = await organization("Shutdown");
  const saved = await entry(context, "Depot terms", LONG);
  const shutdown = new AbortController();
  let stored = 0;
  const { worker, requests, ended } = harness(
    { knowledgeIndexChunksPerRequest: 8, knowledgeIndexMaxChunksPerMinute: 0 },
    {
      // Shutdown arrives when the second round has stored its batch.
      afterRoundStored: () => {
        stored += 1;
        if (stored === 2) shutdown.abort();
      },
      activity: { cancellationSignal: shutdown.signal },
    },
  );
  const result = await worker.indexKnowledge();
  // The second round stored its batch; no further round started.
  expect(result).toEqual({ completed: 0, advanced: 2, deferred: 0, unavailable: 0 });
  expect(requests).toEqual([8, 8]);
  expect(ended()).toEqual(["cancelled"]);
  expect(await job(saved.revisionId)).toMatchObject({
    state: "pending",
    next_index: 16,
    attempts: 0,
    due: true,
  });
}, 180_000);

test("shutdown during a rate wait ends the pass at once", async () => {
  const context = await organization("Shutdown while waiting");
  const saved = await entry(context, "Depot terms", LONG);
  const shutdown = new AbortController();
  // Real time, set to the start of one of the cap's 15-second steps: a pass
  // that begins just before the end of a step earns its chunk at once and has
  // nothing to wait for.
  const startedAt = Date.now();
  const now = () => 1_500_000 + (Date.now() - startedAt);
  const { worker, requests, ended, warnings } = harness(
    {
      knowledgeIndexChunksPerRequest: 8,
      // Four chunks per minute: the request waits 15 seconds for its one chunk
      // of the cap.
      knowledgeIndexMaxChunksPerMinute: 4,
      knowledgeIndexPassBudgetMs: 240_000,
    },
    {
      // The wait follows the claim.
      afterClaim: () => void setTimeout(() => shutdown.abort(), 200),
      activity: { cancellationSignal: shutdown.signal, now },
    },
  );
  await worker.indexKnowledge();
  expect(Date.now() - startedAt).toBeLessThan(10_000);
  // The wait comes before the request: nothing was sent, and the claimed job
  // is given back as it was, due now and without a failure.
  expect(requests).toEqual([]);
  expect(ended()).toEqual(["cancelled"]);
  expect(warnings).toEqual([]);
  expect(await job(saved.revisionId)).toMatchObject({
    state: "pending",
    next_index: 0,
    attempts: 0,
    due: true,
  });
}, 180_000);

// A reviewed defect: with a whole round held, the pass read no clock between
// its wait and its claim. A rate timer due at 2.0 s that returned at 2.75 s was
// followed by a claim at 2.75 s, past a 2.5 s budget. Waits now come after a
// round's claim, before each request, and the budget is read immediately
// before every claim: a late wake delays a request of a round claimed in time,
// and no round is claimed after the budget.
test("a wait that returns late starts no round past the budget", async () => {
  const context = await organization("Late wake");
  const saved = await entry(context, "Depot terms", LONG);
  let clock = 1_000_000;
  const claims: number[] = [];
  const sent: number[] = [];
  const sleeps: number[] = [];
  const { worker, requests, ended } = harness(
    {
      knowledgeIndexJobsPerRound: 1,
      knowledgeIndexChunksPerRequest: 8,
      // 8 chunks per second: a round of 8 chunks is allowed once per second.
      knowledgeIndexMaxChunksPerMinute: 480,
      knowledgeIndexPassBudgetMs: 2_500,
    },
    {
      afterClaim: () => {
        claims.push(clock - 1_000_000);
      },
      embedMany: async (texts) => {
        sent.push(clock - 1_000_000);
        return texts.map(() => [1, 0, 0]);
      },
      activity: {
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          // The second wait returns three quarters of a second late.
          clock += sleeps.length === 2 ? ms + 750 : ms;
        },
      },
    },
  );
  const result = await worker.indexKnowledge();
  // Rounds claimed at 0 s and 1 s, each request waiting a second for its 8
  // chunks. The second request's wait ended at 2.75 s instead of 2 s, past
  // the budget: that round's request goes then, and no third round is claimed.
  expect(claims).toEqual([0, 1_000]);
  expect(sleeps).toEqual([1_000, 1_000]);
  expect(sent).toEqual([1_000, 2_750]);
  expect(requests).toEqual([8, 8]);
  expect(result).toEqual({ completed: 0, advanced: 2, deferred: 0, unavailable: 0 });
  expect(ended()).toEqual(["budget"]);
  expect(await job(saved.revisionId)).toMatchObject({
    state: "pending",
    next_index: 16,
    attempts: 0,
    due: true,
  });
}, 180_000);

// The reviewed defect: a pass waited for a whole round of the cap before its
// first claim, so with the defaults (rounds of 128 chunks at 256 a minute) a
// one-chunk note was sent 30 seconds after the pass started. A request now
// waits only for its own chunks.
test("a one-chunk note is sent at once at the default cap", async () => {
  const context = await organization("One note");
  const saved = await entry(context, "One note", "A note of one chunk.");
  expect(saved.chunks).toBe(1);
  const start = 1_700_000_000_000;
  let clock = start;
  const sent: number[] = [];
  const sleeps: number[] = [];
  // The real defaults: no indexing setting is given.
  const { worker, ended } = harness(
    {},
    {
      embedMany: async (texts) => {
        sent.push(clock - start);
        return texts.map(() => [1, 0, 0]);
      },
      activity: {
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
      },
    },
  );
  expect(await worker.indexKnowledge()).toEqual({
    completed: 1,
    advanced: 0,
    deferred: 0,
    unavailable: 0,
  });
  // One chunk of 256 a minute: the wait is for the cap's next instant, at
  // most 60000 / 256 ms, never for a round.
  expect(sent).toHaveLength(1);
  expect(sent[0]).toBeLessThanOrEqual(Math.ceil(60_000 / 256));
  expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(Math.ceil(60_000 / 256));
  expect(ended()).toEqual(["drained"]);
  expect(await job(saved.revisionId)).toMatchObject({ state: "ready", vectors: 1 });
}, 180_000);

// The reviewed defect: a job waited for the cap before its funding and other
// gates were checked. At the default cap, an unfunded 32-chunk job claimed
// ahead of a funded one-chunk note waited 7.5 seconds for its chunks, was then
// deferred without a request, and the note went out only after that wait. The
// gates now run first, so a job that will not be sent costs the round no wait.
test("a job that will not be sent does not delay the next one in its round", async () => {
  const unfunded = await organization("Unfunded ahead");
  const funded = await organization("Funded behind");
  const waiting = await entry(unfunded, "Depot terms", LONG);
  expect(waiting.chunks).toBeGreaterThanOrEqual(32);
  await shared.admin`INSERT INTO credit_ledger_entries(account_id,type,amount_micros,idempotency_key)
    VALUES(${funded.accountId},'grant',1000000,${`pass-funded-behind:${funded.accountId}`})`;
  const note = await entry(funded, "One note", "A note of one chunk.");
  expect(note.chunks).toBe(1);
  // The unfunded job is the oldest due job, so it is claimed first.
  await shared.admin`UPDATE knowledge_index_jobs SET next_attempt_at=now()-interval '10 minutes'
    WHERE revision_id=${waiting.revisionId}`;
  const start = 1_700_000_000_000;
  let clock = start;
  const sent: number[] = [];
  const sleeps: number[] = [];
  // Paid embedding at the default cap and round (no indexing setting given).
  const { worker, requests, ended } = harness(
    {
      billingMode: "stripe",
      usageLimitsMode: "managed",
      staticUsageLimitsJson: "{}",
      documentEmbeddingProvider: "openai",
      documentEmbeddingBillingMode: "credits",
      documentEmbeddingCreditsActivatedAt: "2026-01-01T00:00:00Z",
      documentEmbeddingRateMicrosPerMillionBytes: 1_000_000,
    },
    {
      embedMany: async (texts) => {
        sent.push(clock - start);
        return texts.map(() => [1, 0, 0]);
      },
      activity: {
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
      },
    },
  );
  expect(await worker.indexKnowledge()).toEqual({
    completed: 1,
    advanced: 0,
    deferred: 1,
    unavailable: 0,
  });
  // The unfunded job is deferred at once, with no request and no wait; the
  // note waits only for the cap's next instant, at most 60000 / 256 ms.
  expect(requests).toEqual([1]);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toBeLessThanOrEqual(Math.ceil(60_000 / 256));
  expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(Math.ceil(60_000 / 256));
  expect(ended()).toEqual(["drained"]);
  expect(await job(waiting.revisionId)).toMatchObject({
    state: "pending",
    next_index: 0,
    vectors: 0,
    due: false,
  });
  expect(await job(note.revisionId)).toMatchObject({ state: "ready", vectors: 1 });
}, 180_000);

// The reviewed defect: a job whose gates passed committed its transaction
// before the rate wait, freezing its generation's billing mode with no request
// sent. Cancelled during the wait, the job was released untouched yet pinned to
// credits, so after the operator turned paid embedding off the next pass
// deferred it instead of indexing it. The wait now rolls the gates' writes back.
test("a job cancelled during its rate wait keeps no frozen billing mode", async () => {
  const context = await organization("Cancelled while waiting");
  await shared.admin`INSERT INTO credit_ledger_entries(account_id,type,amount_micros,idempotency_key)
    VALUES(${context.accountId},'grant',1000000,${`pass-wait-cancel:${context.accountId}`})`;
  const saved = await entry(context, "Depot terms", LONG);
  const paid: Partial<Settings> = {
    billingMode: "stripe",
    usageLimitsMode: "managed",
    staticUsageLimitsJson: "{}",
    documentEmbeddingProvider: "openai",
    documentEmbeddingBillingMode: "credits",
    documentEmbeddingCreditsActivatedAt: "2026-01-01T00:00:00Z",
    documentEmbeddingRateMicrosPerMillionBytes: 1_000_000,
  };
  const frozen = async () => {
    const [row] = await shared.admin<
      Array<{ billing_mode: string | null; billed_generation: number | null; generation: number }>
    >`SELECT billing_mode,billed_generation,generation FROM knowledge_index_jobs
      WHERE revision_id=${saved.revisionId}`;
    return row!;
  };
  const shutdown = new AbortController();
  let clock = 1_700_000_000_000;
  const sleeps: number[] = [];
  // Paid embedding at the default cap: the first request waits for its chunks,
  // and the worker shuts down during that wait.
  const first = harness(paid, {
    activity: {
      now: () => clock,
      cancellationSignal: shutdown.signal,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
        shutdown.abort();
      },
    },
  });
  expect(await first.worker.indexKnowledge()).toEqual({
    completed: 0,
    advanced: 0,
    deferred: 0,
    unavailable: 0,
  });
  expect(sleeps).toHaveLength(1);
  expect(first.requests).toEqual([]);
  expect(first.ended()).toEqual(["cancelled"]);
  expect(await job(saved.revisionId)).toMatchObject({
    state: "pending",
    next_index: 0,
    attempts: 0,
    due: true,
    vectors: 0,
  });
  // The untouched generation has no billing mode frozen on it.
  const untouched = await frozen();
  expect(untouched.billed_generation).not.toBe(untouched.generation);
  // The operator turns paid embedding off; the next pass indexes the job.
  const second = harness({
    ...paid,
    documentEmbeddingBillingMode: "usage_only",
    knowledgeIndexMaxChunksPerMinute: 0,
  });
  const result = await second.worker.indexKnowledge();
  expect(result.completed).toBe(1);
  expect(result.deferred).toBe(0);
  expect(second.ended()).toEqual(["drained"]);
  expect(await job(saved.revisionId)).toMatchObject({ state: "ready", vectors: saved.chunks });
  const indexed = await frozen();
  expect(indexed).toMatchObject({
    billing_mode: "usage_only",
    billed_generation: indexed.generation,
  });
}, 180_000);

/** Four organizations with one long document each: one full round of four jobs. */
async function fourOrganizations(name: string) {
  const saved = [];
  for (let index = 0; index < 4; index += 1)
    saved.push(await entry(await organization(`${name} ${index}`), "Depot terms", LONG));
  return saved;
}

// The reviewed defect: with a four-minute budget, four jobs per round and
// requests of 50 seconds, the second round begins well inside the budget and
// the pass kept starting its requests after the activity's five-minute
// timeout, at 5:08 and 5:58, while the next pass could already run. Checked
// with the hard stop's timer on time, and with a timer that never fires, where
// the clock read before each request and the activity's cancellation at five
// minutes are what is left.
for (const timer of ["on time", "never firing"] as const) {
  test(`a slow round starts no request after the hard stop and gives its jobs back unpenalised (hard stop timer ${timer})`, async () => {
    const saved = await fourOrganizations(`Slow provider ${timer}`);
    const start = 1_700_000_000_000;
    let clock = start;
    // The engine cancels the activity at its five-minute timeout.
    const timeout = new AbortController();
    const due: Array<{ at: number; run: () => void; ran?: boolean }> = [
      { at: start + 300_000, run: () => timeout.abort() },
    ];
    /** Moves the clock, running what falls due; a request stops where it is aborted. */
    const advance = (ms: number, signal?: AbortSignal) => {
      const target = clock + ms;
      for (const event of due.toSorted((left, right) => left.at - right.at)) {
        if (event.ran || event.at > target) continue;
        clock = Math.max(clock, event.at);
        event.ran = true;
        event.run();
        if (signal?.aborted) return;
      }
      clock = target;
    };
    const started: number[] = [];
    const { worker, ended, warnings, counter } = harness(
      {
        knowledgeIndexChunksPerRequest: 8,
        knowledgeIndexPassBudgetMs: 240_000,
      },
      {
        embedMany: async (texts, sent) => {
          started.push(clock - start);
          advance(50_000, sent?.signal);
          if (sent?.signal?.aborted) throw new Error("Request was aborted.");
          return texts.map(() => [1, 0, 0]);
        },
        activity: {
          now: () => clock,
          sleep: async (ms) => advance(ms),
          cancellationSignal: timeout.signal,
          hardStopTimer: (ms, fire) => {
            if (timer === "on time") due.push({ at: clock + ms, run: fire });
            return () => {};
          },
        },
      },
    );
    const result = await worker.indexKnowledge();
    // Round one: four requests from about 0:02. Round two begins at about
    // 3:22, inside the budget; its second request is in flight at the hard
    // stop (4:30) and no other request is started.
    expect(started).toHaveLength(6);
    expect(started[4]).toBeLessThan(240_000);
    expect(Math.max(...started)).toBeLessThan(KNOWLEDGE_INDEX_HARD_STOP_MS);
    if (timer === "on time") {
      // The request in flight was aborted at the hard stop, and the pass was
      // over before the activity's timeout.
      expect(clock - start).toBe(KNOWLEDGE_INDEX_HARD_STOP_MS);
      expect(timeout.signal.aborted).toBe(false);
      expect(ended()).toEqual(["hard_stop"]);
    } else {
      expect(clock - start).toBe(300_000);
      expect(ended()).toEqual(["cancelled"]);
    }
    // Five batches were stored. The aborted request and the two jobs that were
    // never started are not failures of the provider or of the jobs.
    expect(result).toEqual({ completed: 0, advanced: 5, deferred: 0, unavailable: 0 });
    expect(warnings).toEqual([]);
    expect(counter("opengeni_knowledge_index_jobs_total", { outcome: "released" })).toBe(3);
    expect(counter("opengeni_knowledge_index_jobs_total", { outcome: "deferred" })).toBe(0);
    const jobs = await Promise.all(saved.map(async (item) => await job(item.revisionId)));
    // Every job is back in the queue: no lease, due now, no attempt counted.
    for (const row of jobs) expect(row).toMatchObject({ state: "pending", attempts: 0, due: true });
    expect(jobs.map((row) => row.next_index).toSorted((left, right) => left - right)).toEqual([
      8, 8, 8, 16,
    ]);
    expect(jobs.reduce((sum, row) => sum + row.vectors, 0)).toBe(40);
    // The next pass claims all four at once.
    const next = harness({
      knowledgeIndexChunksPerRequest: 8,
      knowledgeIndexMaxChunksPerMinute: 0,
      knowledgeIndexPassBudgetMs: 0,
    });
    await next.worker.indexKnowledge();
    expect(next.requests).toEqual([8, 8, 8, 8]);
  }, 180_000);
}

// A provider client drops its request on the pass's signal. A call that
// ignores the signal (a token source, another embedder) is not waited for.
for (const request of ["honours", "ignores"] as const) {
  test(`cancellation during a request ends it without a provider failure and gives the round's jobs back (the call ${request} the signal)`, async () => {
    const saved = await fourOrganizations(`Cancelled mid-request ${request}`);
    const shutdown = new AbortController();
    const sent: Array<DocumentEmbedOptions | undefined> = [];
    const { worker, requests, ended, warnings, counter } = harness(
      { knowledgeIndexChunksPerRequest: 8, knowledgeIndexMaxChunksPerMinute: 0 },
      {
        embedMany: async (texts, options) => {
          sent.push(options);
          if (sent.length < 2) return texts.map(() => [1, 0, 0]);
          // The second request never answers; cancellation arrives meanwhile.
          return await new Promise<number[][]>((_resolve, reject) => {
            if (request === "honours")
              options?.signal?.addEventListener(
                "abort",
                () => reject(new Error("Request was aborted.")),
                { once: true },
              );
            setTimeout(() => shutdown.abort(), 50);
          });
        },
        activity: { cancellationSignal: shutdown.signal },
      },
    );
    const startedAt = Date.now();
    const result = await worker.indexKnowledge();
    expect(Date.now() - startedAt).toBeLessThan(30_000);
    // Every indexing request is sent once and is tied to the pass's stop signal.
    expect(sent).toHaveLength(2);
    for (const options of sent) {
      expect(options?.retry).toBe(false);
      expect(options?.signal).toBeInstanceOf(AbortSignal);
    }
    expect(sent[1]?.signal?.aborted).toBe(true);
    expect(requests).toEqual([8, 8]);
    expect(result).toEqual({ completed: 0, advanced: 1, deferred: 0, unavailable: 0 });
    expect(ended()).toEqual(["cancelled"]);
    // Not a provider failure: nothing is logged as one and no job backs off.
    expect(warnings).toEqual([]);
    expect(counter("opengeni_knowledge_index_jobs_total", { outcome: "released" })).toBe(3);
    expect(counter("opengeni_knowledge_index_jobs_total", { outcome: "deferred" })).toBe(0);
    const jobs = await Promise.all(saved.map(async (item) => await job(item.revisionId)));
    for (const row of jobs) expect(row).toMatchObject({ state: "pending", attempts: 0, due: true });
    // Only the first request's batch was stored.
    expect(jobs.reduce((sum, row) => sum + row.vectors, 0)).toBe(8);
  }, 180_000);
}

test("a round claimed as the pass is cancelled sends nothing and gives every job back", async () => {
  const saved = await fourOrganizations("Cancelled at the claim");
  const shutdown = new AbortController();
  const { worker, requests, ended, warnings, counter } = harness(
    { knowledgeIndexMaxChunksPerMinute: 0 },
    {
      // Cancellation arrives while the claim is being made.
      afterClaim: () => shutdown.abort(),
      activity: { cancellationSignal: shutdown.signal },
    },
  );
  const result = await worker.indexKnowledge();
  expect(requests).toEqual([]);
  expect(result).toEqual({ completed: 0, advanced: 0, deferred: 0, unavailable: 0 });
  expect(ended()).toEqual(["cancelled"]);
  expect(warnings).toEqual([]);
  expect(counter("opengeni_knowledge_index_jobs_total", { outcome: "released" })).toBe(4);
  for (const item of saved)
    expect(await job(item.revisionId)).toMatchObject({
      state: "pending",
      next_index: 0,
      attempts: 0,
      due: true,
    });
}, 180_000);

test("a budget above the limit is held to it", async () => {
  const context = await organization("Budget above the limit");
  await entry(context, "Depot terms", LONG);
  let clock = 1_700_000_000_000;
  const { worker, requests, ended } = harness(
    {
      knowledgeIndexJobsPerRound: 1,
      knowledgeIndexChunksPerRequest: 8,
      knowledgeIndexMaxChunksPerMinute: 0,
      // Config rejects this; a setting that reaches the pass anyway is clamped
      // to four minutes, so no round starts in the last half minute before the
      // hard stop.
      knowledgeIndexPassBudgetMs: 3_600_000,
    },
    {
      embedMany: async (texts) => {
        clock += 130_000;
        return texts.map(() => [1, 0, 0]);
      },
      activity: { now: () => clock },
    },
  );
  await worker.indexKnowledge();
  // Rounds at 0:00 and 2:10. At 4:20 the four-minute limit has passed.
  expect(requests).toEqual([8, 8]);
  expect(ended()).toEqual(["budget"]);
}, 180_000);

// The reviewed defects. A request the provider rejected with HTTP 429 just
// before the hard stop was judged by the clock read after its transaction had
// rolled back, past the stop, and released as if the pass had aborted it: due
// at once, attempt count cleared, no provider failure recorded. Then the race
// that replaced the clock put one step between the embedder's promise and the
// race, so a stop in the same turn as the answer, right after it, still won.
//
// What happened first decides, exactly. The embedder here returns a promise
// the test settles itself, and the answer and the stop happen back to back in
// one turn, in either order, with nothing in between. The same for
// cancellation and for the hard stop, and for a response as for a rejection.
for (const stop of ["hard stop", "cancellation"] as const) {
  for (const answer of ["a 429", "vectors"] as const) {
    for (const first of ["answer", "stop"] as const) {
      const title =
        first === "answer"
          ? `a request answered with ${answer} and then stopped by ${stop} in the same turn keeps its own outcome`
          : `a request stopped by ${stop} and then answered with ${answer} in the same turn is the pass's stop`;
      test(
        title,
        async () => {
          const saved = await fourOrganizations(`${first} first, ${stop}, ${answer}`);
          const start = 1_700_000_000_000;
          let clock = start;
          const shutdown = new AbortController();
          let hardStop: (() => void) | undefined;
          /** The stop: the clock passes the hard stop and its timer fires, or the activity is cancelled. */
          const arrive = () => {
            if (stop === "cancellation") return shutdown.abort();
            clock = start + KNOWLEDGE_INDEX_HARD_STOP_MS + 5;
            hardStop?.();
          };
          const requests: number[] = [];
          const { worker, ended, warnings, counter } = harness(
            { knowledgeIndexChunksPerRequest: 8, knowledgeIndexMaxChunksPerMinute: 0 },
            {
              embedder: {
                model: "knowledge-index-pass-test",
                dimensions: 3,
                embedQuery: async () => [1, 0, 0],
                // Not an async function: the pass gets this very promise.
                embedMany: (texts) => {
                  requests.push(texts.length);
                  return new Promise<number[][]>((resolve, reject) => {
                    const settle = () =>
                      answer === "a 429"
                        ? reject(Object.assign(new Error("rate limited"), { status: 429 }))
                        : resolve(texts.map(() => [1, 0, 0]));
                    // One turn, some time into the request: both, back to back.
                    setTimeout(() => {
                      if (first === "answer") {
                        settle();
                        arrive();
                      } else {
                        arrive();
                        settle();
                      }
                    }, 20);
                  });
                },
              },
              activity: {
                now: () => clock,
                cancellationSignal: shutdown.signal,
                hardStopTimer: (_ms, fire) => {
                  hardStop = fire;
                  return () => {};
                },
              },
            },
          );
          const result = await worker.indexKnowledge();
          // One request was sent. The three jobs behind it were never started.
          expect(requests).toEqual([8]);
          const jobs = await Promise.all(saved.map(async (item) => await job(item.revisionId)));
          const stopLabel = stop === "hard stop" ? "hard_stop" : "cancelled";
          if (first === "stop") {
            // Cut short by the pass: all four jobs are given back, and the
            // answer that came in the same turn counts for nothing.
            expect(result).toEqual({ completed: 0, advanced: 0, deferred: 0, unavailable: 0 });
            expect(warnings).toEqual([]);
            expect(ended()).toEqual([stopLabel]);
            expect(counter("opengeni_knowledge_index_jobs_total", { outcome: "released" })).toBe(4);
            for (const row of jobs)
              expect(row).toMatchObject({ state: "pending", attempts: 0, due: true, vectors: 0 });
            return;
          }
          expect(counter("opengeni_knowledge_index_jobs_total", { outcome: "released" })).toBe(3);
          const unstarted = jobs.filter((row) => row.attempts === 0 && row.next_index === 0);
          expect(unstarted).toHaveLength(3);
          for (const row of unstarted) expect(row).toMatchObject({ state: "pending", due: true });
          const answered = jobs.find((row) => !unstarted.includes(row));
          if (answer === "a 429") {
            // A provider failure: logged, the pass ends on it, and the job keeps
            // its attempt and waits for its backoff.
            expect(result).toEqual({ completed: 0, advanced: 0, deferred: 1, unavailable: 0 });
            expect(warnings).toEqual([
              {
                errorClass: "KnowledgeIndexOperationError",
                errorCode: "knowledge_index_embedding_failed",
                origin: "worker",
                status: 429,
              },
            ]);
            expect(ended()).toEqual(["provider_failure"]);
            expect(answered).toMatchObject({
              state: "pending",
              attempts: 1,
              due: false,
              vectors: 0,
            });
          } else {
            // Stored as always: the stop came after the response.
            expect(result).toEqual({ completed: 0, advanced: 1, deferred: 0, unavailable: 0 });
            expect(warnings).toEqual([]);
            expect(ended()).toEqual([stopLabel]);
            expect(answered).toMatchObject({
              state: "pending",
              next_index: 8,
              due: true,
              vectors: 8,
            });
          }
        },
        180_000,
      );
    }
  }
}

// A promise that had already settled when the embedder returned it is the
// call's outcome as well, and so is a call that throws instead of returning.
for (const outcome of ["an already rejected promise", "a throw"] as const) {
  test(`${outcome} from the embedder is a provider failure even when the stop comes in the same turn`, async () => {
    const context = await organization(`Embedder returns ${outcome}`);
    const saved = await entry(context, "One note", "A note of one chunk.");
    const shutdown = new AbortController();
    const refusal = () => Object.assign(new Error("rate limited"), { status: 429 });
    const { worker, ended, warnings } = harness(
      { knowledgeIndexMaxChunksPerMinute: 0 },
      {
        embedder: {
          model: "knowledge-index-pass-test",
          dimensions: 3,
          embedQuery: async () => [1, 0, 0],
          embedMany: () => {
            // Cancellation in the next step after the outcome exists.
            queueMicrotask(() => shutdown.abort());
            if (outcome === "a throw") throw refusal();
            return Promise.reject(refusal());
          },
        },
        activity: { cancellationSignal: shutdown.signal },
      },
    );
    const result = await worker.indexKnowledge();
    expect(result).toEqual({ completed: 0, advanced: 0, deferred: 1, unavailable: 0 });
    expect(warnings).toMatchObject([
      { errorCode: "knowledge_index_embedding_failed", status: 429 },
    ]);
    expect(ended()).toEqual(["provider_failure"]);
    expect(await job(saved.revisionId)).toMatchObject({
      state: "pending",
      attempts: 1,
      due: false,
    });
  }, 180_000);
}

// The other direction: a request the pass cut short is the pass's doing,
// whatever error the call then raises. The provider client raises its own
// abort error; another embedder may raise one that reads like a provider
// failure, from its own listener on the signal.
test("a request the provider client drops on cancellation is not a provider failure", async () => {
  const shutdown = new AbortController();
  let received = 0;
  const server = Bun.serve({
    port: 0,
    async fetch() {
      received += 1;
      setTimeout(() => shutdown.abort(), 50);
      // Slower than the test waits: only the abort ends this request.
      await Bun.sleep(10_000);
      return Response.json({ data: [{ embedding: [1, 0, 0] }] });
    },
  });
  try {
    const embedder = new OpenAIEmbeddingProvider({
      apiKey: "test-key",
      baseURL: `http://127.0.0.1:${server.port}/v1`,
      model: "knowledge-index-abort-test",
      dimensions: 3,
    });
    const context = await organization("Dropped by the client");
    const saved = await entry(context, "One note", "A note of one chunk.");
    const { worker, ended, warnings, counter } = harness(
      { knowledgeIndexMaxChunksPerMinute: 0 },
      { embedder, activity: { cancellationSignal: shutdown.signal } },
    );
    const startedAt = Date.now();
    const result = await worker.indexKnowledge();
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(received).toBe(1);
    expect(result).toEqual({ completed: 0, advanced: 0, deferred: 0, unavailable: 0 });
    expect(warnings).toEqual([]);
    expect(ended()).toEqual(["cancelled"]);
    expect(counter("opengeni_knowledge_index_jobs_total", { outcome: "released" })).toBe(1);
    expect(await job(saved.revisionId)).toMatchObject({
      state: "pending",
      attempts: 0,
      due: true,
      vectors: 0,
    });
  } finally {
    server.stop(true);
  }
}, 180_000);

test("a cut-short call that raises an error like a provider failure is still the pass's stop", async () => {
  const context = await organization("Abort that reads like a failure");
  const saved = await entry(context, "One note", "A note of one chunk.");
  const shutdown = new AbortController();
  const { worker, ended, warnings, counter } = harness(
    { knowledgeIndexMaxChunksPerMinute: 0 },
    {
      embedder: {
        model: "knowledge-index-pass-test",
        dimensions: 3,
        embedQuery: async () => [1, 0, 0],
        // Not an async function: its own listener rejects the call in the
        // same step in which the signal aborts.
        embedMany: (_texts, options) =>
          new Promise<number[][]>((_resolve, reject) => {
            options?.signal?.addEventListener("abort", () =>
              reject(
                Object.assign(
                  new Error("upstream failed", {
                    cause: new DOMException("This operation was aborted", "AbortError"),
                  }),
                  { status: 500 },
                ),
              ),
            );
            setTimeout(() => shutdown.abort(), 50);
          }),
      },
      activity: { cancellationSignal: shutdown.signal },
    },
  );
  const result = await worker.indexKnowledge();
  expect(result).toEqual({ completed: 0, advanced: 0, deferred: 0, unavailable: 0 });
  expect(warnings).toEqual([]);
  expect(ended()).toEqual(["cancelled"]);
  expect(counter("opengeni_knowledge_index_jobs_total", { outcome: "released" })).toBe(1);
  expect(await job(saved.revisionId)).toMatchObject({ state: "pending", attempts: 0, due: true });
}, 180_000);

// A call that ignores the signal is abandoned at the stop. What it returns or
// raises afterwards is nobody's: it is neither stored nor held against the job.
for (const late of ["vectors", "a 429"] as const) {
  test(`a call abandoned at cancellation that later answers with ${late} changes nothing`, async () => {
    const context = await organization(`Late answer ${late}`);
    const saved = await entry(context, "One note", "A note of one chunk.");
    const shutdown = new AbortController();
    let answered = false;
    const { worker, ended, warnings } = harness(
      { knowledgeIndexMaxChunksPerMinute: 0 },
      {
        embedMany: async (texts) => {
          setTimeout(() => shutdown.abort(), 50);
          await Bun.sleep(300);
          answered = true;
          if (late === "a 429") throw Object.assign(new Error("rate limited"), { status: 429 });
          return texts.map(() => [1, 0, 0]);
        },
        activity: { cancellationSignal: shutdown.signal },
      },
    );
    const result = await worker.indexKnowledge();
    // The pass did not wait for the answer.
    expect(answered).toBe(false);
    const released = { state: "pending", attempts: 0, due: true, vectors: 0 };
    expect(result).toEqual({ completed: 0, advanced: 0, deferred: 0, unavailable: 0 });
    expect(ended()).toEqual(["cancelled"]);
    expect(await job(saved.revisionId)).toMatchObject(released);
    // The answer arrives, and nothing follows from it.
    await Bun.sleep(500);
    expect(answered).toBe(true);
    expect(warnings).toEqual([]);
    expect(await job(saved.revisionId)).toMatchObject(released);
  }, 180_000);
}
