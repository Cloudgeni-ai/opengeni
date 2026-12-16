import { describe, expect, test } from "bun:test";
import type { KnowledgeIndexClaim } from "@opengeni/db";
import { INDEX_BATCH_CHUNKS, indexCorpus, type IndexStore } from "./indexing";

const DIMENSIONS = 3;
const embedder = {
  model: "test-embedder",
  dimensions: DIMENSIONS,
  embedMany: async (inputs: string[]) => inputs.map(() => [1, 0, 0]),
};

function claimFor(entry: number): KnowledgeIndexClaim {
  const id = `00000000-0000-4000-8000-${String(entry).padStart(12, "0")}`;
  return {
    accountId: "11111111-1111-4111-8111-111111111111",
    entryId: id,
    revisionId: id,
    leaseId: id,
    model: embedder.model,
    dimensions: DIMENSIONS,
    generation: 1,
    nextIndex: 0,
    billingAttribution: { kind: "unknown" },
  };
}

/**
 * A queue of `contents` jobs. A job is leased from its claim until it is
 * completed, and `log` records every call in order, so a test can see that no
 * job is claimed while another is still being indexed.
 */
function queue(contents: string[], overrides: Partial<IndexStore> = {}) {
  const log: string[] = [];
  const done = new Set<number>();
  const appended = new Map<number, number>();
  let leased: number | null = null;
  const entryOf = (claim: KnowledgeIndexClaim) => Number(claim.entryId.slice(-12));
  const store: IndexStore = {
    claimOne: async () => {
      const next = contents.findIndex((_, entry) => !done.has(entry));
      if (leased !== null) throw new Error(`claimed while entry ${leased} still holds its lease`);
      if (next < 0) return null;
      leased = next;
      log.push(`claim ${next}`);
      return claimFor(next);
    },
    read: async (claim) => {
      log.push(`read ${entryOf(claim)}`);
      return {
        entry: { title: `Entry ${entryOf(claim)}`, content: contents[entryOf(claim)]! },
        nextIndex: 0,
      };
    },
    append: async (claim, expectedNextIndex, chunks) => {
      const entry = entryOf(claim);
      expect(expectedNextIndex).toBe(appended.get(entry) ?? 0);
      appended.set(entry, expectedNextIndex + chunks.length);
      log.push(`append ${entry} x${chunks.length}`);
    },
    complete: async (claim, expectedNextIndex) => {
      const entry = entryOf(claim);
      expect(expectedNextIndex).toBe(appended.get(entry) ?? 0);
      done.add(entry);
      leased = null;
      log.push(`complete ${entry}`);
      return { status: "ready" };
    },
    ...overrides,
  };
  return { store, log, appended };
}

describe("Knowledge retrieval eval indexing", () => {
  test("claims each job only when the one before it is complete", async () => {
    // The second entry needs more than one embedding request.
    const long = "word ".repeat(INDEX_BATCH_CHUNKS * 250);
    const { store, log, appended } = queue(["A short entry.", long, "Another short entry."]);
    const result = await indexCorpus(store, embedder, 3);
    expect(result.jobs).toBe(3);
    expect(result.chunks).toBe([...appended.values()].reduce((total, count) => total + count, 0));
    expect(appended.get(1)!).toBeGreaterThan(INDEX_BATCH_CHUNKS);
    // Every claim is followed by that job's own read, appends and completion.
    expect(log.filter((line) => /^(claim|complete)/u.test(line))).toEqual([
      "claim 0",
      "complete 0",
      "claim 1",
      "complete 1",
      "claim 2",
      "complete 2",
    ]);
  });

  test("an empty queue indexes nothing and returns", async () => {
    const { store } = queue([]);
    expect(await indexCorpus(store, embedder, 0)).toEqual({ jobs: 0, chunks: 0 });
  });

  test("a job whose source cannot be read stops the run", async () => {
    const { store } = queue(["One."], { read: async () => null });
    await expect(indexCorpus(store, embedder, 1)).rejects.toThrow(
      /Indexing entry .* failed after 0 of 1 entries: its source could not be read/u,
    );
  });

  test("a job that does not end ready stops the run", async () => {
    const { store } = queue(["One."], { complete: async () => ({ status: "pending" }) });
    await expect(indexCorpus(store, embedder, 1)).rejects.toThrow(/it ended pending/u);
  });

  test("a provider failure stops the run and keeps its cause", async () => {
    const outage = new Error("provider timed out");
    const { store } = queue(["One."]);
    const failing = { ...embedder, embedMany: async () => Promise.reject(outage) };
    const error = await indexCorpus(store, failing, 1).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("provider timed out");
    expect((error as Error).cause).toBe(outage);
  });

  test("a lost lease at the append stops the run", async () => {
    const { store } = queue(["One."], {
      append: async () => Promise.reject(new Error("Knowledge index lease unavailable")),
    });
    await expect(indexCorpus(store, embedder, 1)).rejects.toThrow(
      /Knowledge index lease unavailable/u,
    );
  });

  test("a job that keeps coming back cannot loop forever", async () => {
    // Completion reports ready but the job stays due, as a claim for another
    // model would make it.
    let claims = 0;
    const { store } = queue(["One."], {
      claimOne: async () => {
        claims += 1;
        return claimFor(0);
      },
      complete: async () => ({ status: "ready" }),
      append: async () => undefined,
    });
    await expect(indexCorpus(store, embedder, 1)).rejects.toThrow(
      /a completed job became due again/u,
    );
    expect(claims).toBe(2);
  });
});
