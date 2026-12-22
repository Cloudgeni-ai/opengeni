import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Row = { candidate: string; questions: number; returned: number; halfShown: number };

const directory = await mkdtemp(join(tmpdir(), "card-budget-"));
afterAll(() => rm(directory, { recursive: true, force: true }));

/** Runs the scorer on the records and returns its machine-readable result. */
async function score(name: string, records: unknown[]): Promise<Record<string, Row[]>> {
  const file = join(directory, `${name}.jsonl`);
  await writeFile(file, records.map((record) => JSON.stringify(record)).join("\n"));
  const run = Bun.spawnSync(["bun", join(import.meta.dir, "card-budget.ts"), "--responses", file]);
  expect(run.exitCode).toBe(0);
  return JSON.parse(run.stderr.toString().trim().split("\n").at(-1)!) as Record<string, Row[]>;
}

const ID = "5f0c1b1e-2f0a-4c55-8a51-0d6a3b2f7c11";
// The opening repeats later in the entry, so searching for it finds two places.
const OPENING = "Rotate the vault code every 30 days. ";
const CONTENT = `${OPENING}Other text in between. ${OPENING}The end.`;

/** One search whose response is the complete contract entry with only a preview. */
const record = (extra: Record<string, unknown>) => ({
  dataset: "fixture",
  mode: "vector",
  query: "q1",
  relevant: [{ entryId: ID, content: CONTENT, range: { start: 0, end: OPENING.length } }],
  response: { entries: [{ id: ID, revision: { preview: OPENING }, excerpts: [] }] },
  ...extra,
});

describe("card-budget.ts", () => {
  test("a contract entry's preview counts from the start even when the entry repeats it", async () => {
    const output = await score("preview", [record({})]);
    const rows = output["fixture vector"]!;
    const complete = rows.find((row) => row.candidate.startsWith("complete response"))!;
    expect(complete.returned).toBe(1);
    expect(complete.halfShown).toBe(1);
  }, 60_000);

  test("one query searched at two embedding sizes is two groups, not two queries", async () => {
    const output = await score("dimensions", [
      record({ dimensions: 3072 }),
      record({ dimensions: 1024 }),
      record({ mode: "keyword", dimensions: null }),
    ]);
    expect(Object.keys(output).sort()).toEqual([
      "fixture keyword",
      "fixture vector 1024 dimensions",
      "fixture vector 3072 dimensions",
    ]);
    for (const rows of Object.values(output)) for (const row of rows) expect(row.questions).toBe(1);
  }, 60_000);
});
