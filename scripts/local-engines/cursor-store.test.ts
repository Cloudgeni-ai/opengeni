import { afterEach, expect, test } from "bun:test";
import type { LocalAgentDocument, LocalAgentRunDocument } from "@cursor/sdk";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cursorStore } from "./cursor-store.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
// The real paging needs the whole SDK; the order and cursors are its own.
const pages = {
  paginateAgentDocuments: (items: readonly LocalAgentDocument[]) => ({ items }),
  paginateRunDocuments: (items: readonly LocalAgentRunDocument[]) => ({
    items: items.toSorted((left, right) => left.turnNumber - right.turnNumber),
  }),
  paginateCheckpointBlobIds: (ids: readonly string[]) => ({ items: ids.toSorted() }),
};
const at = (root: string) => cursorStore(root, pages);
function fresh() {
  const root = mkdtempSync(join(tmpdir(), "cursor-store-"));
  roots.push(root);
  return root;
}
const agent = (agentId: string, updatedAt = 1): LocalAgentDocument => ({
  agentId,
  cwd: "/chat",
  status: "idle",
  createdAt: 1,
  updatedAt,
  sdkMetadata: { key: "kept" },
});
const run = (agentId: string, runId: string, turnNumber: number): LocalAgentRunDocument => ({
  agentId,
  runId,
  turnNumber,
  status: "running",
  createdAt: 1,
  updatedAt: 1,
});

test("another store on the same folder reads everything back", async () => {
  const root = fresh();
  const store = at(root);
  await store.agents.create({ agent: agent("a") });
  await store.agents.update({ agent: agent("a", 2) });
  await store.runs.create({ run: run("a", "r2", 2) });
  await store.runs.create({ run: run("a", "r1", 1) });
  await store.checkpoints.create({ agentId: "a", blobId: "b/1", data: new Uint8Array([0, 255]) });

  const again = at(root);
  expect(await again.agents.get({ agentId: "a" })).toEqual(agent("a", 2));
  expect(
    (await again.runs.list({ filter: { agentIds: ["a"] } })).items.map((r) => r.runId),
  ).toEqual(["r1", "r2"]);
  const blob = await again.checkpoints.get({ agentId: "a", blobId: "b/1" });
  expect([...blob!]).toEqual([0, 255]);
  expect((await again.checkpoints.list()).items).toEqual(["b/1"]);
});

test("what isn't there reads as nothing, also another agent's entry", async () => {
  const store = at(fresh());
  expect(await store.agents.get({ agentId: "a" })).toBeNull();
  expect((await store.agents.list()).items).toEqual([]);
  expect(await store.checkpoints.get({ agentId: "a", blobId: "b" })).toBeNull();
  await store.runs.create({ run: run("a", "r", 1) });
  expect(await store.runs.get({ agentId: "other", runId: "r" })).toBeNull();
});

test("writes to one entry land in order, and leave no temporary files", async () => {
  const root = fresh();
  const store = at(root);
  await Promise.all(
    Array.from({ length: 50 }, (_, i) => store.agents.update({ agent: agent("a", i) })),
  );
  expect((await store.agents.get({ agentId: "a" }))?.updatedAt).toBe(49);
  expect(readdirSync(join(root, "agents"))).toEqual(["a.entry"]);
});

test("deleting follows the filter", async () => {
  const store = at(fresh());
  for (const id of ["a", "b"]) {
    await store.agents.create({ agent: agent(id) });
    await store.runs.create({ run: run(id, `run-${id}`, 1) });
    await store.checkpoints.create({ agentId: id, blobId: "x", data: new Uint8Array([1]) });
    await store.checkpoints.create({ agentId: id, blobId: "y", data: new Uint8Array([2]) });
  }
  await store.checkpoints.delete({ filter: { agentIds: ["a"], blobIds: ["x"] } });
  expect((await store.checkpoints.list({ filter: { agentIds: ["a"] } })).items).toEqual(["y"]);
  expect((await store.checkpoints.list({ filter: { agentIds: ["b"] } })).items).toEqual(["x", "y"]);
  await store.runs.delete({ filter: { agentIds: ["a"] } });
  expect((await store.runs.list()).items.map((r) => r.runId)).toEqual(["run-b"]);
  await store.agents.delete({ filter: { agentIds: ["a"] } });
  expect((await store.agents.list()).items.map((a) => a.agentId)).toEqual(["b"]);
});

test("streamed text is never written", () => {
  expect(at(fresh()).persistRunEvents).toBe(false);
});
