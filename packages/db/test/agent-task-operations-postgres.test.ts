// Agent tasks in PostgreSQL, held to the plain in-memory world: the same steps
// must give the same answers, counts and news. Then what only a database can get
// wrong: writes at the same time, and mistakes planted in it.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import { createDb, type Database, type DbClient, rawRows, withWorkspaceRls } from "../src/database";
import type { AgentTaskChatFacts } from "../src/agent-tasks/facts";
import { WorkspaceControlBusyError } from "../src/session-control/workspace-lock";
import {
  addAgentTaskNeed,
  changeAgentTaskText,
  createAgentTasks,
  dropAgentTask,
  dropTasksOfDeletedChats,
  giveAgentTask,
  noteAgentTasksRead,
  reopenAgentTask,
  settleAgentTask,
} from "../src/agent-tasks/write";
import {
  agentTaskWorkspace,
  MADE_UP,
  makeUpChatFacts,
  takeSteps,
} from "./fixtures/agent-task-database";
import { playAgentTasks } from "./fixtures/agent-task-play";
import type { Chat, Task } from "./fixtures/agent-task-world";
import { RecordingWorld } from "./fixtures/agent-task-record";

setDefaultTimeout(120_000);

let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("agent-task-operations");
  if (!shared) throw new Error("Real PostgreSQL is required");
  client = createDb(shared.appUrl, { max: 12 });
  await makeUpChatFacts(shared.admin);
}, 600_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

async function replay(seed: number, tasks: number, facts: AgentTaskChatFacts = MADE_UP) {
  let world!: RecordingWorld;
  const played = playAgentTasks({
    seed,
    tasks,
    world: (chats) => (world = new RecordingWorld(chats)),
  });
  expect(played.problems).toEqual([]);
  return await retake(world, facts);
}

/** Takes the steps of a world in PostgreSQL, and gives what came out differently. */
async function retake(world: RecordingWorld, facts: AgentTaskChatFacts) {
  const { scope, chats } = await agentTaskWorkspace(client.db, shared!.admin, world.chats.length);
  return await takeSteps(client.db, shared!.admin, scope, chats, world.steps, facts);
}

/** A worker stops, and the chat above it waits after it was told. Random plays seldom do just that. */
function toldAndWaits() {
  const world = new RecordingWorld(3);
  const [lead, middle, worker] = world.chats as [Chat, Chat, Chat];
  const [top] = [...world.create(lead, null, [{ owner: middle, needs: [] }]).tasks] as [Task];
  world.create(middle, top, [{ owner: worker, needs: [] }]);
  world.stop(worker);
  world.begin(middle);
  world.end(middle, true, world.now + 1000);
  world.now += 1000;
  world.begin(middle);
  world.end(middle, true);
  world.begin(lead);
  world.end(lead, true);
  return world;
}

describe("the same steps in PostgreSQL", () => {
  for (const [seed, tasks] of [
    [1, 20],
    [2, 20],
    [3, 20],
    [4, 20],
    [5, 20],
    // A chat stops, and one further up hears of it with more that stands still.
    [10, 30],
    [6, 60],
  ] as const) {
    test(`give the same answers, counts and news: ${tasks} tasks, seed ${seed}`, async () => {
      expect(await replay(seed, tasks)).toEqual([]);
    });
  }
  test("and of a chat that waits after it was told", async () => {
    expect(await retake(toldAndWaits(), MADE_UP)).toEqual([]);
  });
});

/** A change a trigger makes to every row it sees, as a mistake in the code would. */
const trigger = (table: string, when: string, body: string) => ({
  plant: `create function planted() returns trigger language plpgsql as $$ begin ${body} end $$;
    create trigger planted before ${when} on ${table} for each row execute function planted();`,
  clear: `drop trigger planted on ${table}; drop function planted();`,
});
const facts = (change: Partial<AgentTaskChatFacts>) => ({ facts: { ...MADE_UP, ...change } });
type Planted = { plant?: string; clear?: string; facts?: AgentTaskChatFacts };
const PLANTED: Record<string, Planted> = {
  "settled tasks under one still count": trigger(
    "agent_tasks",
    "update",
    "new.open_under := greatest(new.open_under, old.open_under); return new;",
  ),
  "settled needs still count": trigger(
    "agent_tasks",
    "update",
    "new.open_needs := greatest(new.open_needs, old.open_needs); return new;",
  ),
  "a standstill after a wait has the old name": trigger(
    "agent_tasks",
    "update",
    "new.ready_revision := old.ready_revision; return new;",
  ),
  "the owner isn't told that it can go on": trigger(
    "agent_tasks",
    "update",
    "new.needs_revision := old.needs_revision; return new;",
  ),
  "a late answer from an earlier owner counts": trigger(
    "agent_tasks",
    "update",
    "new.owner_epoch := old.owner_epoch; return new;",
  ),
  "an earlier owner stays the asker": trigger(
    "agent_task_groups",
    "update",
    "new.asker_session_id := old.asker_session_id; return new;",
  ),
  "results aren't written down as told": trigger(
    "agent_task_told",
    "insert",
    "if new.kind = 'result' then return null; end if; return new;",
  ),
  "a turn that was cut off counts as told": facts({
    turns: sql`(select id, nullif(ended, 'cut_off') as ended from made_up_turns)`,
  }),
  "a wait that is over counts as done": facts({
    turns: sql`(select id, replace(ended, 'waited', 'done') as ended from made_up_turns)`,
  }),
  "a second stop is the first one": facts({
    chats: sql`(select workspace_id, id, left(stopped, 0) as stopped, gave_up, turn_id,
      wait_turn_ids from made_up_chats)`,
  }),
  "a chat that waits isn't seen to": facts({
    chats: sql`(select workspace_id, id, stopped, gave_up, turn_id, '{}'::uuid[] as wait_turn_ids
      from made_up_chats)`,
  }),
};

describe("a mistake planted in the database is caught", () => {
  for (const [name, planted] of Object.entries(PLANTED)) {
    test(name, async () => {
      if (planted.plant) await shared!.admin.unsafe(planted.plant);
      try {
        let caught = await retake(toldAndWaits(), planted.facts ?? MADE_UP);
        // Play 5 catches the others today. The rest are there for when the player changes.
        for (const seed of [5, 8, 6, 10, 1, 2, 3, 4]) {
          if (caught.length > 0) break;
          caught = await replay(seed, 20, planted.facts);
        }
        expect(caught.length).toBeGreaterThan(0);
      } finally {
        if (planted.clear) await shared!.admin.unsafe(planted.clear);
      }
    });
  }
});

type World = Awaited<ReturnType<typeof agentTaskWorkspace>>;
const chatActor = (sessionId: string, turnId: string | null = null) => ({
  sessionId,
  turnId,
  subjectId: "user:somebody",
  authority: null,
});
const person = { ...chatActor(""), sessionId: null };
const run = <T>({ scope }: World, act: (tx: Database) => Promise<T>) =>
  withWorkspaceRls(client.db, scope.workspaceId, (scoped) =>
    scoped.transaction((tx) => act(tx as unknown as Database)),
  );
const make = async (
  world: World,
  asker: string,
  above: string | null,
  owners: (string | null)[],
) => {
  const made = await run(world, (tx) =>
    createAgentTasks(
      tx,
      world.scope,
      chatActor(asker),
      above,
      owners.map((owner, index) => ({ title: `Task ${index}`, body: "", owner })),
    ),
  );
  if (!made.ok) throw new Error(made.why);
  return made.tasks.map((task) => task.id);
};
const done = (world: World, chat: string, taskId: string, known = "1.1.0.0") =>
  run(world, (tx) =>
    settleAgentTask(tx, world.scope, MADE_UP, chatActor(chat), {
      taskId,
      state: "done",
      say: "Done.",
      known,
    }),
  );

/** Where what is stored differs from what the links say. */
const mismatches = (world: World) =>
  run(world, (tx) =>
    rawRows(
      tx,
      sql`select t.number, t.state, t.open_needs, t.open_under, real.needs, real.under,
          g.asker_session_id, above.owner_session_id as above_owner
        from agent_tasks t
        join agent_task_groups g on g.id = t.group_id
        left join agent_tasks above on above.id = g.under_task_id
        cross join lateral (select
          (select count(*) from agent_task_needs n join agent_tasks o on o.id = n.needs_task_id
            where n.task_id = t.id and o.state = 'open') as needs,
          (select count(*) from agent_task_groups gu join agent_tasks o on o.group_id = gu.id
            where gu.under_task_id = t.id and o.state = 'open') as under) real
        where t.workspace_id = ${world.scope.workspaceId} and (
          t.open_needs <> real.needs or t.open_under <> real.under
          or (t.state = 'done' and real.under > 0)
          or (t.state = 'open' and above.state <> 'open')
          or (above.id is not null and g.asker_session_id is distinct from above.owner_session_id))`,
    ),
  );

describe("writes at the same time", () => {
  test("the last two needs settled together free the task once", async () => {
    const world = await agentTaskWorkspace(client.db, shared!.admin, 4);
    const [lead, a, b, c] = world.chats as [string, string, string, string];
    for (let round = 0; round < 10; round += 1) {
      const [first, second, last] = (await make(world, lead, null, [a, b, c])) as [
        string,
        string,
        string,
      ];
      for (const needsTaskId of [first, second]) {
        await run(world, (tx) =>
          addAgentTaskNeed(tx, world.scope, person, { taskId: last, needsTaskId }),
        );
      }
      const answers = await Promise.all([done(world, a, first), done(world, b, second)]);
      expect(answers.every((answer) => answer.ok)).toBe(true);
      const [row] = await shared!.admin`
        select open_needs, needs_revision, ready_revision from agent_tasks where id = ${last}`;
      expect({ ...row }).toEqual({ open_needs: 0, needs_revision: 1, ready_revision: 1 });
    }
  });

  test("two links that make a circle together: one is refused", async () => {
    const world = await agentTaskWorkspace(client.db, shared!.admin, 1);
    const [lead] = world.chats as [string];
    for (let round = 0; round < 10; round += 1) {
      const [a, b] = (await make(world, lead, null, [lead, lead])) as [string, string];
      const link = (taskId: string, needsTaskId: string) =>
        run(world, (tx) => addAgentTaskNeed(tx, world.scope, person, { taskId, needsTaskId }));
      const answers = await Promise.all([link(a, b), link(b, a)]);
      expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
    }
  });

  test("a task isn't done while another is created under it", async () => {
    const world = await agentTaskWorkspace(client.db, shared!.admin, 2);
    const [lead, a] = world.chats as [string, string];
    for (let round = 0; round < 10; round += 1) {
      const [task] = (await make(world, lead, null, [a])) as [string];
      const [settled, created] = await Promise.all([
        done(world, a, task),
        run(world, (tx) =>
          createAgentTasks(tx, world.scope, chatActor(lead), task, [
            { title: "One more", body: "", owner: a },
          ]),
        ),
      ]);
      expect([settled.ok, created.ok].filter(Boolean)).toHaveLength(1);
    }
    expect(await mismatches(world)).toEqual([]);
  });

  test("eight chats at once, with chats deleted: no deadlock, and every count is right", async () => {
    const world = await agentTaskWorkspace(client.db, shared!.admin, 14);
    const { scope, chats } = world;
    const [top] = (await make(world, chats[0]!, null, [chats[0]!])) as [string];
    await make(world, chats[0]!, top, chats.slice(1));
    const pick = <Item>(items: readonly Item[]) => items[Math.floor(Math.random() * items.length)]!;
    const alive = new Set(chats);
    const failures: string[] = [];
    const refusals = new Set<string>();
    let linked: { taskId: string; needsTaskId: string } | null = null;

    const act = async () => {
      const chat = pick([...alive]);
      const rows = await run(world, (tx) =>
        rawRows<{ id: string; owner: string | null; known: string }>(
          tx,
          sql`select id, owner_session_id as owner,
            concat_ws('.', owner_epoch, text_revision, settled_revision, needs_revision) as known
            from agent_tasks where number > 1 order by random() limit 30`,
        ),
      );
      const task = pick(rows);
      const roll = Math.random();
      const owner = pick([...alive]);
      const answer = await run(world, async (tx) => {
        if (roll < 0.3) {
          const mine = rows.find((row) => row.owner === chat) ?? task;
          return await settleAgentTask(tx, scope, MADE_UP, chatActor(chat), {
            taskId: mine.id,
            state: Math.random() < 0.8 ? "done" : "dropped",
            say: "So it ended.",
            known: mine.known,
          });
        }
        if (roll < 0.55) {
          return await createAgentTasks(tx, scope, person, task.id, [
            { title: "Part one", body: "", owner },
            { title: "Part two", body: "", owner: pick([...alive]), needsPlaces: [0] },
          ]);
        }
        if (roll < 0.75) {
          return await giveAgentTask(tx, scope, MADE_UP, person, { taskId: task.id, owner });
        }
        if (roll < 0.9) {
          const input = { taskId: task.id, needsTaskId: pick(rows).id };
          // Half the time the other way round of the last link, which makes a circle.
          const back = linked && { taskId: linked.needsTaskId, needsTaskId: linked.taskId };
          const link = back && Math.random() < 0.5 ? back : input;
          const added = await addAgentTaskNeed(tx, scope, person, link);
          if (added.ok) linked = link;
          return added;
        }
        if (roll < 0.95) {
          const input = { taskId: task.id, say: "Not needed." };
          return await dropAgentTask(tx, scope, MADE_UP, person, input);
        }
        const again = { taskId: task.id, say: "Once more." };
        return await reopenAgentTask(tx, scope, MADE_UP, person, again);
      });
      if (!answer.ok) refusals.add(answer.why);
    };
    const remove = async (chat: string) => {
      alive.delete(chat);
      for (;;) {
        try {
          await run(world, async (tx) => {
            await tx.execute(sql`select id from sessions where id = ${chat} for update nowait`);
            await dropTasksOfDeletedChats(tx, scope, MADE_UP, [chat]);
          });
          return;
        } catch (error) {
          // Somebody else has the tasks or the chat: try again, never wait in a ring.
          const busy = error instanceof WorkspaceControlBusyError;
          const held = /could not obtain lock/.test(`${error} ${(error as Error).cause}`);
          if (!busy && !held) throw error;
          await Bun.sleep(2 + Math.random() * 5);
        }
      }
    };
    const worker = async (index: number) => {
      for (let round = 0; round < 60; round += 1) {
        try {
          if (index === 0 && round % 15 === 7 && alive.size > 6) await remove(pick(chats.slice(1)));
          else await act();
        } catch (error) {
          failures.push(`${error} ${(error as Error).cause}`);
        }
      }
    };
    await Promise.all(Array.from({ length: 8 }, (_, index) => worker(index)));
    expect(failures).toEqual([]);
    expect(await mismatches(world)).toEqual([]);
    // It met the hard cases, too.
    expect([...refusals]).toEqual(expect.arrayContaining(["still_waits", "circle"]));
  });
});

/** A chat in a turn that is running. */
const inTurn = async (sessionId: string) => {
  const turnId = crypto.randomUUID();
  await shared!.admin`insert into made_up_turns (id) values (${turnId})`;
  return { ...chatActor(sessionId), sessionId, turnId };
};
const read = (world: World, by: Awaited<ReturnType<typeof inTurn>>, taskId: string) =>
  run(world, (tx) => noteAgentTasksRead(tx, world.scope, by, [taskId]));

describe("who may do what", () => {
  test("a stranger may do nothing, and only the owner or the nearest asker adds parts", async () => {
    const world = await agentTaskWorkspace(client.db, shared!.admin, 4);
    const { scope } = world;
    const [lead, middle, worker, stranger] = world.chats as [string, string, string, string];
    const [top] = (await make(world, lead, null, [middle])) as [string];
    const [part] = (await make(world, middle, top, [worker])) as [string];
    const refused = { ok: false as const, why: "not_allowed" as const };
    type By = Awaited<ReturnType<typeof inTurn>>;
    const as = async <T>(chat: string, act: (tx: Database, by: By) => Promise<T>) => {
      const by = await inTurn(chat);
      await read(world, by, part);
      return await run(world, (tx) => act(tx, by));
    };
    const add = (chat: string) =>
      as(chat, (tx, by) =>
        createAgentTasks(tx, scope, by, part, [{ title: "More", body: "", owner: null }]),
      );
    const give = (chat: string) =>
      as(chat, (tx, by) => giveAgentTask(tx, scope, MADE_UP, by, { taskId: part, owner: worker }));
    const drop = (chat: string) =>
      as(chat, (tx, by) => dropAgentTask(tx, scope, MADE_UP, by, { taskId: part, say: "No." }));
    const change = (chat: string) =>
      as(chat, (tx, by) => changeAgentTaskText(tx, scope, MADE_UP, by, { taskId: part, body: "" }));
    for (const act of [add, give, drop, change]) expect(await act(stranger)).toEqual(refused);
    // The one who asked for the task above may change it, but not add to it.
    expect(await add(lead)).toEqual(refused);
    expect(await give(lead)).toEqual({ ok: true });
    // An owner can't change what others want of it.
    expect(await change(worker)).toEqual(refused);
    expect(await change(lead)).toEqual({ ok: true });
    expect((await add(middle)).ok).toBe(true);
  });

  test("a chat that hasn't read a task as it is can't stand behind it", async () => {
    const world = await agentTaskWorkspace(client.db, shared!.admin, 3);
    const { scope } = world;
    const [lead, a, b] = world.chats as [string, string, string];
    const by = await inTurn(lead);
    const made = await run(world, (tx) =>
      createAgentTasks(tx, scope, by, null, [{ title: "Task", body: "Text one", owner: a }]),
    );
    if (!made.ok) throw new Error(made.why);
    const taskId = made.tasks[0]!.id;
    const give = () =>
      run(world, (tx) => giveAgentTask(tx, scope, MADE_UP, by, { taskId, owner: b }));
    const change = (who: typeof by | typeof person, title?: string, body?: string) =>
      run(world, (tx) => changeAgentTaskText(tx, scope, MADE_UP, who, { taskId, title, body }));
    const texts = async () => {
      const [row] = await shared!.admin`select title, body from agent_tasks where id = ${taskId}`;
      return [row!.title, row!.body];
    };
    const changed = { ok: false as const, why: "changed" as const };
    // It wrote the first text itself.
    expect(await give()).toEqual({ ok: true });
    await change(person, undefined, "Text\u0000 two");
    expect(await texts()).toEqual(["Task", "Text two"]);
    // A new title would make the body its own.
    expect(await change(by, "Title")).toEqual(changed);
    expect(await give()).toEqual(changed);
    await read(world, by, taskId);
    expect(await change(by, "Title")).toEqual({ ok: true });
    expect(await texts()).toEqual(["Title", "Text two"]);
    expect(await give()).toEqual({ ok: true });
    // Reading it in a turn that was cut off doesn't count.
    await shared!.admin`update made_up_turns set ended = 'cut_off' where id = ${by.turnId}`;
    expect(await give()).toEqual(changed);
    // Nor does having read it before it was opened again with other words.
    const later = await inTurn(lead);
    const drop = () =>
      run(world, (tx) => dropAgentTask(tx, scope, MADE_UP, person, { taskId, say: "Stop." }));
    const reopen = (who: typeof later | typeof person) =>
      run(world, (tx) => reopenAgentTask(tx, scope, MADE_UP, who, { taskId, say: "Go on." }));
    await read(world, later, taskId);
    await drop();
    expect(await reopen(later)).toEqual({ ok: true });
    await drop();
    await reopen(person);
    await drop();
    expect(await reopen(later)).toEqual(changed);
  });

  test("a deletion leaves a person's own tasks and what others had left to a person", async () => {
    const world = await agentTaskWorkspace(client.db, shared!.admin, 4);
    const { scope } = world;
    const [lead, owner, second, unrelated] = world.chats as [string, string, string, string];
    const [handedBack] = (await make(world, lead, null, [owner])) as [string];
    const own = await run(world, (tx) =>
      createAgentTasks(tx, scope, person, null, [{ title: "Mine", body: "", owner: second }]),
    );
    if (!own.ok) throw new Error(own.why);
    const remove = (chat: string) =>
      run(world, async (tx) => {
        await dropTasksOfDeletedChats(tx, scope, MADE_UP, [chat]);
        await tx.execute(sql`delete from made_up_chats where id = ${chat}`);
      });
    await remove(lead);
    await run(world, (tx) =>
      giveAgentTask(tx, scope, MADE_UP, person, { taskId: handedBack, owner: null }),
    );
    await remove(unrelated);
    await remove(second);
    const rows = await shared!.admin`select state from agent_tasks
      where id = any(${[handedBack, own.tasks[0]!.id]}::uuid[])`;
    expect(rows.map((row) => row.state)).toEqual(["open", "open"]);
  });

  test("a count on a task the reader can't see is an error, never a wrong number", async () => {
    const world = await agentTaskWorkspace(client.db, shared!.admin, 2);
    const [lead, a] = world.chats as [string, string];
    const [top] = (await make(world, lead, null, [lead])) as [string];
    const [part] = (await make(world, lead, top, [a])) as [string];
    await shared!.admin.unsafe(`create policy planted on agent_tasks as restrictive
      using (current_setting('planted.hides', true) is distinct from id::text)`);
    try {
      const settle = run(world, async (tx) => {
        await tx.execute(sql`select set_config('planted.hides', ${top}, true)`);
        return await settleAgentTask(tx, world.scope, MADE_UP, chatActor(a) as never, {
          taskId: part,
          state: "done",
          say: "Done.",
          known: "1.1.0.0",
        });
      });
      await expect(settle).rejects.toThrow("missing");
    } finally {
      await shared!.admin`drop policy planted on agent_tasks`;
    }
  });
});
