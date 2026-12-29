import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  claimKnowledgeIndexJobs,
  continueKnowledgeIndexJob,
  createDb,
  saveKnowledgeEntry,
  type KnowledgeContext,
  type KnowledgeIndexClaim,
} from "../src";

// Migration 2049: knowledge_index_claim takes turns between organizations.
let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
const accounts: string[] = [];
const MODEL = { model: "fair-claim-embedding", dimensions: 3 };

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("knowledge-index-fair-claim");
  if (!acquired) throw new Error("Knowledge index claim verification requires PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 6 });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);
afterEach(async () => {
  // Each test owns the whole queue of its database.
  for (const accountId of accounts.splice(0)) {
    await shared.admin`DELETE FROM managed_accounts WHERE id=${accountId}`;
  }
});

/** An organization with `count` queued jobs, the first one due the longest:
 * job i became due `oldestSeconds - i` seconds ago. */
async function organization(count: number, oldestSeconds: number, accountId = crypto.randomUUID()) {
  const workspaceId = crypto.randomUUID();
  accounts.push(accountId);
  await shared.admin`INSERT INTO managed_accounts(id,name) VALUES(${accountId},'Fair claim')`;
  await shared.admin`INSERT INTO workspaces(id,account_id,name) VALUES(${workspaceId},${accountId},'Fair claim workspace')`;
  const context: KnowledgeContext = {
    accountId,
    workspaceId,
    actor: {
      kind: "human",
      principalKind: "human_session",
      subjectId: `user:${crypto.randomUUID()}`,
      writeScopes: ["workspace"],
      settingsScopes: ["workspace"],
      review: true,
    },
  };
  const revisions: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const saved = await saveKnowledgeEntry(client.db, context, {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      scope: "workspace",
      entry: { kind: "fact", title: `Fact ${index}`, content: `Indexed wording ${index}.` },
    });
    await shared.admin`UPDATE knowledge_index_jobs
      SET next_attempt_at=clock_timestamp()-make_interval(secs => ${oldestSeconds - index})
      WHERE revision_id=${saved.revisionId}`;
    revisions.push(saved.revisionId);
  }
  return { accountId, revisions };
}

const claim = (limit: number, model = MODEL) =>
  claimKnowledgeIndexJobs(client.db, { ...model, limit });
const revisionsOf = (claims: KnowledgeIndexClaim[]) => claims.map((item) => item.revisionId);

test("one organization is claimed oldest first, as before", async () => {
  const only = await organization(5, 500);
  expect(revisionsOf(await claim(3))).toEqual(only.revisions.slice(0, 3));
  // The first three are leased; the next claim continues in the same order.
  expect(revisionsOf(await claim(3))).toEqual(only.revisions.slice(3));
  expect(await claim(3)).toEqual([]);
}, 180_000);

test("a limit of one is the old order across organizations", async () => {
  const large = await organization(3, 900);
  const small = await organization(1, 100);
  const order: string[] = [];
  for (let round = 0; round < 4; round += 1) order.push(...revisionsOf(await claim(1)));
  expect(order).toEqual([...large.revisions, ...small.revisions]);
}, 180_000);

test("a large import does not hold back other organizations", async () => {
  const large = await organization(8, 900);
  const second = await organization(1, 100);
  const third = await organization(1, 50);
  const claims = await claim(4);
  const claimed = revisionsOf(claims);
  // The oldest job of all comes first; every other organization gets its turn
  // in the same claim; the place left over goes to the large one's next job.
  expect(claimed[0]).toBe(large.revisions[0]!);
  expect(claimed).toHaveLength(4);
  expect(claimed).toContain(second.revisions[0]!);
  expect(claimed).toContain(third.revisions[0]!);
  expect(claimed.filter((revision) => large.revisions.includes(revision)).sort()).toEqual(
    large.revisions.slice(0, 2).sort(),
  );
  // The old order would have returned the large organization's four oldest.
  const waits = new Map(claims.map((item) => [item.revisionId, item.waitedMs ?? -1]));
  expect(waits.get(large.revisions[0]!)).toBeGreaterThanOrEqual(899_000);
  expect(waits.get(third.revisions[0]!)).toBeGreaterThanOrEqual(49_000);
  expect(waits.get(third.revisions[0]!)).toBeLessThan(899_000);
}, 180_000);

test("the released worker's limit of two serves the oldest job and one other organization", async () => {
  const large = await organization(6, 900);
  const small = await organization(1, 100);
  const claimed = revisionsOf(await claim(2));
  expect(claimed).toEqual([large.revisions[0]!, small.revisions[0]!]);
}, 180_000);

test("with more organizations than places, each place goes to a different organization", async () => {
  const large = await organization(6, 900);
  const others = [];
  for (let index = 0; index < 6; index += 1) others.push(await organization(2, 300 - index));
  const claims = await claim(4);
  expect(claims[0]!.revisionId).toBe(large.revisions[0]!);
  expect(new Set(claims.map((item) => item.accountId)).size).toBe(4);
  // Each organization other than the large one starts with its own oldest job.
  for (const item of claims.slice(1)) {
    const owner = others.find((other) => other.accountId === item.accountId);
    if (owner) expect(item.revisionId).toBe(owner.revisions[0]!);
  }
}, 180_000);

test("an organization with one long document keeps its turn while others queue behind a large import", async () => {
  // Evenly spaced organization ids, so the random starting point of each
  // claim lands before each of them a quarter of the time.
  const large = await organization(90, 900, "20000000-0000-4000-8000-000000000001");
  const long = await organization(1, 60, "60000000-0000-4000-8000-000000000001");
  const third = await organization(1, 50, "a0000000-0000-4000-8000-000000000001");
  const fourth = await organization(1, 40, "e0000000-0000-4000-8000-000000000001");
  const served = new Map<string, number>();
  const rounds = 80;
  for (let round = 0; round < rounds; round += 1) {
    const claims = await claim(2);
    expect(claims).toHaveLength(2);
    // The oldest job is always the large import's, until it is through.
    expect(claims[0]!.accountId).toBe(large.accountId);
    for (const item of claims) {
      served.set(item.accountId, (served.get(item.accountId) ?? 0) + 1);
      // Every job behaves like a long document: one batch, then due again.
      await continueKnowledgeIndexJob(client.db, item);
    }
  }
  // 80 second places shared by four organizations. The old order gave the
  // three small ones none of the first 90 claims; here one of them misses all
  // 80 turns with a chance of at most 0.75^80, about one in ten billion.
  for (const other of [long, third, fourth]) {
    expect(served.get(other.accountId) ?? 0).toBeGreaterThan(0);
  }
  expect(served.get(large.accountId)).toBeGreaterThanOrEqual(rounds);
}, 180_000);

test("a rebuild after a model change shares each claim with unfinished work", async () => {
  const indexed = await organization(3, 900);
  // Mark the first organization's jobs indexed under an older model.
  await shared.admin`UPDATE knowledge_index_jobs SET state='ready',model='older-embedding',
    dimensions=3,generation=1,completed_generation=1,next_index=1
    WHERE account_id=${indexed.accountId}`;
  const fresh = await organization(3, 100);
  const first = await claim(2);
  // The oldest job of all is a rebuild; the other place is the fresh work.
  expect(revisionsOf(first)).toEqual([indexed.revisions[0]!, fresh.revisions[0]!]);
  const rebuild = first[0]!;
  expect(rebuild.generation).toBe(2);
  expect(rebuild.nextIndex).toBe(0);
  // A rebuild's due time is when it was last indexed, so it reports no wait.
  expect(rebuild.waitedMs).toBeUndefined();
  expect(first[1]!.waitedMs).toBeGreaterThanOrEqual(99_000);
  // With no unfinished work left, the rebuilds fill every place oldest first.
  await shared.admin`DELETE FROM managed_accounts WHERE id=${fresh.accountId}`;
  expect(revisionsOf(await claim(2))).toEqual(indexed.revisions.slice(1));
}, 180_000);

test("leased and not yet due jobs are never claimed, in any place", async () => {
  const large = await organization(4, 900);
  const waiting = await organization(2, 100);
  await shared.admin`UPDATE knowledge_index_jobs SET next_attempt_at=clock_timestamp()+interval '1 hour'
    WHERE account_id=${waiting.accountId}`;
  const first = revisionsOf(await claim(2));
  expect(first).toEqual(large.revisions.slice(0, 2));
  // The two leased jobs stay with their holder; nothing of the waiting
  // organization is due.
  expect(revisionsOf(await claim(20))).toEqual(large.revisions.slice(2));
  expect(await claim(20)).toEqual([]);
  const [leases] = await shared.admin<Array<{ running: number }>>`
    SELECT count(*)::int AS running FROM knowledge_index_jobs
    WHERE account_id=${large.accountId} AND state='running' AND lease_until>clock_timestamp()`;
  expect(leases?.running).toBe(4);
}, 180_000);

/** Run `work` while another connection holds row locks on these jobs. */
async function whileLocked<T>(revisions: string[], work: () => Promise<T>): Promise<T> {
  return (await shared.admin.begin(async (holder) => {
    await holder`SELECT revision_id FROM knowledge_index_jobs
      WHERE revision_id=ANY(${revisions}::uuid[]) FOR UPDATE`;
    return await work();
  })) as T;
}

test("a job another connection holds locked never hides a due job behind it", async () => {
  const only = await organization(2, 500);
  // The oldest job is locked: a limit of one still claims the next one, as the
  // old order did, instead of reporting an empty queue.
  const behind = await whileLocked([only.revisions[0]!], async () => await claim(1));
  expect(revisionsOf(behind)).toEqual([only.revisions[1]!]);
  // Released, the oldest job is claimed; then nothing is due.
  expect(revisionsOf(await claim(1))).toEqual([only.revisions[0]!]);
  expect(await claim(1)).toEqual([]);
}, 180_000);

test("locked jobs cost no place: the claim fills up with the oldest jobs it can lock", async () => {
  const large = await organization(6, 900);
  const second = await organization(1, 100);
  const third = await organization(2, 50);
  // Locked: the oldest job of all, the large organization's next two (its
  // turns), and the second organization's only job.
  const locked = [...large.revisions.slice(0, 3), second.revisions[0]!];
  const claims = await whileLocked(locked, async () => await claim(4));
  const claimed = revisionsOf(claims);
  // Four due jobs can still be locked, so all four places are filled.
  expect(claimed).toHaveLength(4);
  for (const revision of locked) expect(claimed).not.toContain(revision);
  // The first place is the oldest job that can be locked. The third
  // organization takes both turns that can be locked (the large organization's
  // own turns are locked or already taken), and the place the turns left empty
  // goes to the next oldest job that can be locked.
  expect(claimed[0]).toBe(large.revisions[3]!);
  expect([...claimed].sort()).toEqual(
    [large.revisions[3]!, large.revisions[4]!, ...third.revisions].sort(),
  );
  // With the large organization's oldest jobs locked again, the claim returns
  // exactly the two due jobs that are left, not an empty list.
  const rest = large.revisions.slice(0, 3);
  const last = await whileLocked(rest, async () => await claim(4));
  expect(revisionsOf(last).sort()).toEqual([large.revisions[5]!, second.revisions[0]!].sort());
  // Only claimed jobs were locked or leased: the released ones are all due.
  expect(revisionsOf(await claim(4))).toEqual(rest);
  expect(await claim(4)).toEqual([]);
}, 180_000);

test("the claim keeps its routine contract and uses the organization index", async () => {
  const [routine] = await shared.admin<
    Array<{ definer: boolean; config: string[]; language: string; publicExecute: boolean }>
  >`SELECT p.prosecdef AS definer, p.proconfig AS config, l.lanname AS language,
      has_function_privilege('public', p.oid, 'EXECUTE') AS "publicExecute"
    FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang
    WHERE p.oid='knowledge_index_claim(text,integer,integer)'::regprocedure`;
  expect(routine).toMatchObject({ definer: true, language: "plpgsql", publicExecute: false });
  expect(routine?.config).toEqual(["search_path=pg_catalog, public, pg_temp"]);
  const [index] = await shared.admin<Array<{ definition: string; valid: boolean }>>`
    SELECT pg_get_indexdef(i.indexrelid) AS definition, i.indisvalid AS valid
    FROM pg_index i WHERE i.indexrelid='knowledge_index_jobs_account_due'::regclass`;
  expect(index?.valid).toBe(true);
  expect(index?.definition).toContain("(account_id, next_attempt_at, revision_id)");
  for (const limit of [0, 21]) {
    // Awaited inside a function: a postgres.js query runs only once awaited.
    const invalid = async () =>
      await shared.admin`SELECT knowledge_index_claim('fair-claim-embedding',3,${limit}::integer)`;
    await expect(invalid()).rejects.toThrow("Invalid Knowledge indexing claim");
  }
}, 180_000);
