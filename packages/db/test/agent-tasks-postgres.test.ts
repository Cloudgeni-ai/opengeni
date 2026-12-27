// The tables of agent tasks (docs/design/agent-tasks.md): who may see a task,
// and what stays when a chat is deleted.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { eq } from "drizzle-orm";
import {
  createDb,
  type Database,
  type DbClient,
  withWorkspaceRls,
  withWorkspaceSubjectRls,
} from "../src";
import * as schema from "../src/schema";
import { decisionCardFixture } from "./fixtures/decision-cards";

setDefaultTimeout(60_000);

let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("agent-tasks");
  if (!shared) throw new Error("Real PostgreSQL is required");
  client = createDb(shared.appUrl, { max: 4 });
}, 600_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

/** One task Ada's `asker` gave to `owner`, with a line in each table. */
async function setup(visibility: { asker: Visibility; owner: Visibility }, askedBy = "ada") {
  const fixture = await decisionCardFixture(client.db, shared!.admin);
  const { scope, chat } = fixture;
  const asker = await chat(visibility.asker);
  const owner = await chat(visibility.owner);
  const people = { ada: fixture.ada, bea: fixture.bea };
  const task = await withWorkspaceRls(client.db, scope.workspaceId, async (tx) => {
    await tx.insert(schema.agentTaskCounters).values({ ...scope, lastNumber: 2 });
    const [group] = await tx
      .insert(schema.agentTaskGroups)
      .values({
        ...scope,
        askedBySessionId: asker.id,
        askerSessionId: asker.id,
        askedByChat: true,
        askedBySubjectId: askedBy === "ada" ? people.ada : people.bea,
      })
      .returning();
    const rows = await tx
      .insert(schema.agentTasks)
      .values(
        [1, 2].map((number) => ({
          ...scope,
          number,
          groupId: group!.id,
          key: `key ${number}`,
          keySessionId: asker.id,
          title: `Task ${number}`,
          body: "",
          ownerSessionId: owner.id,
        })),
      )
      .returning();
    const [first, second] = rows as [(typeof rows)[number], (typeof rows)[number]];
    const line = { ...scope, taskId: first.id };
    await tx.insert(schema.agentTaskNeeds).values({ ...line, needsTaskId: second.id });
    await tx.insert(schema.agentTaskLog).values({ ...line, kind: "created", sessionId: asker.id });
    await tx.insert(schema.agentTaskTold).values({
      ...line,
      sessionId: owner.id,
      turnId: crypto.randomUUID(),
      kind: "assignment",
      name: "1.1.0.0",
    });
    return first;
  });
  const seenBy = async (person: keyof typeof people) =>
    await withWorkspaceSubjectRls(client.db, scope.workspaceId, people[person], async (tx) => ({
      tasks: (await tx.select().from(schema.agentTasks)).length,
      needs: (await tx.select().from(schema.agentTaskNeeds)).length,
      log: (await tx.select().from(schema.agentTaskLog)).length,
      told: (await tx.select().from(schema.agentTaskTold)).length,
    }));
  return { ...fixture, asker, owner, task, seenBy };
}
type Visibility = "workspace_shared" | "user_private";

const everything = { tasks: 2, needs: 1, log: 1, told: 1 };
const nothing = { tasks: 0, needs: 0, log: 0, told: 0 };

describe("who sees a task", () => {
  test("nobody but the person in both chats when they are private", async () => {
    const { seenBy } = await setup({ asker: "user_private", owner: "user_private" });
    expect(await seenBy("ada")).toEqual(everything);
    expect(await seenBy("bea")).toEqual(nothing);
  });

  test("whoever can see the asker's chat, or the owner's", async () => {
    const shareAsker = await setup({ asker: "workspace_shared", owner: "user_private" });
    expect(await shareAsker.seenBy("bea")).toEqual(everything);
    const shareOwner = await setup({ asker: "user_private", owner: "workspace_shared" });
    expect(await shareOwner.seenBy("bea")).toEqual(everything);
  });

  test("the person who asked, even if they can open neither chat", async () => {
    const { seenBy } = await setup({ asker: "user_private", owner: "user_private" }, "bea");
    expect(await seenBy("bea")).toEqual(everything);
  });

  test("nobody in another workspace", async () => {
    await setup({ asker: "workspace_shared", owner: "workspace_shared" });
    const other = await setup({ asker: "workspace_shared", owner: "workspace_shared" });
    expect(await other.seenBy("ada")).toEqual(everything);
  });
});

describe("the rows", () => {
  test("a key names one task of the chat that asked", async () => {
    const { scope, task } = await setup({ asker: "workspace_shared", owner: "workspace_shared" });
    const again = withWorkspaceRls(client.db, scope.workspaceId, async (tx) => {
      const { id: _, ...copy } = task;
      await tx.insert(schema.agentTasks).values({ ...copy, number: 3 });
    });
    await expect(again).rejects.toThrow();
  });

  test("the log can't be changed or removed", async () => {
    const { scope } = await setup({ asker: "workspace_shared", owner: "workspace_shared" });
    for (const write of [
      (tx: Database) => tx.delete(schema.agentTaskLog),
      (tx: Database) => tx.update(schema.agentTaskLog).set({ say: "Something else" }),
    ]) {
      await expect(withWorkspaceRls(client.db, scope.workspaceId, write)).rejects.toThrow();
    }
  });

  test("a task and what its chats heard outlive them, and its key then names nothing", async () => {
    const { scope, task, asker, owner } = await setup({
      asker: "workspace_shared",
      owner: "workspace_shared",
    });
    await shared!.admin`delete from sessions where id in (${asker.id}, ${owner.id})`;
    const [[left], told] = await withWorkspaceRls(client.db, scope.workspaceId, async (tx) => [
      await tx.select().from(schema.agentTasks).where(eq(schema.agentTasks.id, task.id)),
      await tx.select().from(schema.agentTaskTold),
    ]);
    expect(told).toHaveLength(1);
    expect(left).toMatchObject({ ownerSessionId: null, keySessionId: null });
    expect(left!.title).toBe("Task 1");
  });
});
