// The search that finds who must hear of a task: what makes it start, and that
// nothing is lost when it fails, dies, or something commits late.
import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import { AGENT_TASK_CHAT_FACTS } from "../src/agent-tasks/chat-facts";
import { assignmentNameSql } from "../src/agent-tasks/facts";
import type { AgentTaskNews } from "../src/agent-tasks/news";
import {
  agentTaskSearchesAvailable,
  listAgentTaskSearches,
  searchAgentTaskNews,
} from "../src/agent-tasks/search";
import { createAgentTasks, settleAgentTask } from "../src/agent-tasks/write";
import { createDb, type Database, type DbClient, rawRows, withWorkspaceRls } from "../src/database";
import { decisionCardFixture } from "./fixtures/decision-cards";

setDefaultTimeout(120_000);

let shared: SharedTestDatabase | null = null;
let client: DbClient;
let world: Awaited<ReturnType<typeof decisionCardFixture>>;
let lead: string;
let worker: string;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("agent-task-search");
  if (!shared) throw new Error("Real PostgreSQL is required");
  client = createDb(shared.appUrl, { max: 6 });
}, 600_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

/** A lead, and a worker that is at work on a task of its. */
beforeEach(async () => {
  world = await decisionCardFixture(client.db, shared!.admin);
  lead = (await world.chat()).id;
  worker = (await world.chat()).id;
  await give(lead, worker);
  await status(worker, "running");
  await quiet();
});

const run = <T>(act: (tx: Database) => Promise<T>) =>
  withWorkspaceRls(client.db, world.scope.workspaceId, async (scoped) =>
    scoped.transaction((tx) => act(tx as unknown as Database)),
  );
const actor = (sessionId: string) => ({
  sessionId,
  turnId: null,
  subjectId: "user:somebody",
  authority: null,
});

async function give(asker: string, owner: string): Promise<string> {
  const created = await run((tx) =>
    createAgentTasks(tx, world.scope, actor(asker), null, [
      { title: "Fix it", body: "All of it.", owner },
    ]),
  );
  if (!created.ok) throw new Error(created.why);
  return created.tasks[0]!.id;
}

/** As the engine writes it: with the time, which leaves the transaction with the chat. */
const status = (chat: string, to: string) =>
  shared!
    .admin`update sessions set status = ${to}, updated_at = clock_timestamp() where id = ${chat}`;

const stop = (chat: string) => status(chat, "cancelled");

const rested = () =>
  shared!.admin`update agent_task_searches set rest_until = '-infinity'
    where workspace_id = ${world.scope.workspaceId}`;

type Told = [chat: string, kind: string][];
const heard = (news: Map<string, AgentTaskNews>): Told =>
  [...news].flatMap(([chat, { assignments, groups }]) => [
    ...assignments.map((): Told[number] => [chat, "assignment"]),
    ...groups.flatMap(({ items }) => items.map((item): Told[number] => [chat, item.kind])),
  ]);

/** One search, as if the last one had rested. */
async function search(
  tell: (told: Told) => Promise<void> = async () => undefined,
): Promise<{ came: string; told: Told }> {
  await rested();
  let told: Told = [];
  const came = await searchAgentTaskNews(
    client.db,
    world.scope,
    AGENT_TASK_CHAT_FACTS,
    async (news) => {
      told = heard(news);
      await tell(told);
    },
  );
  return { came, told };
}

/** Searches until nothing is new. Other tests' open transactions on the server delay that. */
async function quiet(): Promise<void> {
  const deadline = Date.now() + 60_000;
  while ((await search()).came !== "nothing new") {
    if (Date.now() > deadline) throw new Error("Something is always new");
    await Bun.sleep(20);
  }
}

test("a chat that stops is found, and then nothing is new", async () => {
  await stop(worker);
  expect(await search()).toEqual({ came: "searched", told: [[lead, "standstill"]] });
  await quiet();
});

test("a new task and its result are found", async () => {
  const other = (await world.chat()).id;
  const task = await give(lead, other);
  expect((await search()).told).toContainEqual([other, "assignment"]);
  await quiet();
  const settled = await run(async (tx) => {
    const [row] = await rawRows<{ known: string }>(
      tx,
      sql`select ${assignmentNameSql} as known from agent_tasks t where t.id = ${task}`,
    );
    const word = { taskId: task, state: "done" as const, say: "It works.", known: row!.known };
    return await settleAgentTask(tx, world.scope, AGENT_TASK_CHAT_FACTS, actor(other), word);
  });
  expect(settled.ok).toBe(true);
  expect((await search()).told).toContainEqual([lead, "result"]);
});

test("chats that run, or have nothing to do with tasks, start no search", async () => {
  const stranger = (await world.chat()).id;
  await quiet();
  await status(worker, "running");
  await stop(stranger);
  expect((await search()).came).toBe("nothing new");
});

test("a chat above the owner that is paused is found", async () => {
  const above = (await world.chat()).id;
  await shared!.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set parent_session_id = ${above} where id = ${worker}`;
  });
  await quiet();
  await shared!.admin`update sessions
    set direct_control_state = 'paused', direct_pause_revision = 1, control_version = 1, updated_at = clock_timestamp()
    where id = ${above}`;
  expect(await search()).toEqual({ came: "searched", told: [[lead, "standstill"]] });
});

test("a stop that commits after a later search began is found by the next", async () => {
  const late = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  const stopping = shared!.admin.begin(async (tx) => {
    await tx`update sessions set status = 'cancelled', updated_at = clock_timestamp() where id = ${worker}`;
    written.resolve();
    await late.promise;
  });
  await written.promise;
  // Something written after the stop is seen first.
  await give(lead, (await world.chat()).id);
  expect((await search()).told).not.toContainEqual([lead, "standstill"]);
  late.resolve();
  await stopping;
  expect((await search()).told).toContainEqual([lead, "standstill"]);
});

test("a search that fails to tell leaves the news to the next", async () => {
  await stop(worker);
  await expect(
    search(async () => {
      throw new Error("The worker died");
    }),
  ).rejects.toThrow("The worker died");
  // The claim holds for a while, in case the worker is only slow.
  const claimed = await searchAgentTaskNews(
    client.db,
    world.scope,
    AGENT_TASK_CHAT_FACTS,
    async () => undefined,
  );
  expect(claimed).toBe("not now");
  expect(await search()).toEqual({ came: "searched", told: [[lead, "standstill"]] });
});

test("one search at a time, and a slow one writes its end after another has begun", async () => {
  await stop(worker);
  const told: string[] = [];
  const [first, second] = await Promise.all(
    [1, 2].map(() =>
      searchAgentTaskNews(client.db, world.scope, AGENT_TASK_CHAT_FACTS, async (news) => {
        told.push(...news.keys());
        await Bun.sleep(500);
      }),
    ),
  );
  expect([first, second].sort()).toEqual(["not now", "searched"]);
  expect(told).toEqual([lead]);

  await status(worker, "running");
  await stop(worker);
  const state = async () =>
    (
      await shared!.admin`select seen_xid::text as seen, searched_at::text as searched,
          rest_until::text as until
        from agent_task_searches where workspace_id = ${world.scope.workspaceId}`
    )[0]!;
  let taken: Awaited<ReturnType<typeof state>>;
  await search(async () => {
    await shared!.admin`update agent_task_searches set rest_until = now() + interval '1 hour'
      where workspace_id = ${world.scope.workspaceId}`;
    taken = await state();
  });
  const ended = await state();
  expect(ended.until).toBe(taken!.until);
  expect(BigInt(ended.seen)).toBeGreaterThan(BigInt(taken!.seen));
  expect(ended.searched).not.toBe(taken!.searched);
});

test("it rests after a search, and looks at everything when a minute has passed", async () => {
  await stop(worker);
  expect((await search()).came).toBe("searched");
  const [rest] = await shared!.admin<{ ms: number }[]>`
    select extract(epoch from rest_until - searched_at)::float8 * 1000 as ms
    from agent_task_searches where workspace_id = ${world.scope.workspaceId}`;
  expect(rest!.ms).toBeGreaterThan(0);

  await status(worker, "running");
  await stop(worker);
  await search(() => Bun.sleep(1_000));
  const [told] = await shared!.admin<{ ms: number }[]>`
    select extract(epoch from rest_until - searched_at)::float8 * 1000 as ms
    from agent_task_searches where workspace_id = ${world.scope.workspaceId}`;
  expect(told!.ms).toBeGreaterThan(1_000);
  await quiet();
  await shared!.admin`update agent_task_searches set searched_at = now() - interval '61 seconds'
    where workspace_id = ${world.scope.workspaceId}`;
  expect((await search()).came).toBe("searched");
});

test("only workspaces with tasks turned on are listed, once the list is granted", async () => {
  const listed = async () =>
    (await listAgentTaskSearches(client.db, 1000)).filter(
      ({ workspaceId }) => workspaceId === world.scope.workspaceId,
    );
  const definer = "opengeni_private.list_agent_task_searches_v1(integer)";
  expect(await agentTaskSearchesAvailable(client.db)).toBe(false);
  await shared!.admin.unsafe(`grant execute on function ${definer} to opengeni_app`);
  expect(await agentTaskSearchesAvailable(client.db)).toBe(true);
  await rested();
  expect(await listed()).toEqual([]);
  await shared!.admin`update workspaces
    set settings = settings || '{"agentTasksEnabled": true}' where id = ${world.scope.workspaceId}`;
  expect(await listed()).toEqual([world.scope]);
  // One where nothing is new goes behind those that have waited longer.
  await quiet();
  const [place] = await shared!.admin<{ rested: boolean }[]>`
    select rest_until > now() - interval '1 minute' as rested
    from agent_task_searches where workspace_id = ${world.scope.workspaceId}`;
  expect(place!.rested).toBe(true);
  await shared!.admin`update agent_task_searches set rest_until = now() + interval '1 hour'
    where workspace_id = ${world.scope.workspaceId}`;
  expect(await listed()).toEqual([]);
});
