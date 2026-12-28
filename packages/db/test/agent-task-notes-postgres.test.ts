// Notes on a task: which go with it to its next owner, and that nobody hands it on
// without having read them.
import { expect, setDefaultTimeout, test } from "bun:test";
import { type AgentTaskItem, callAgentTasks, readAgentTasks } from "../src";
import {
  actorOf,
  begin,
  cancel,
  chat,
  claim,
  client,
  end,
  lead,
  search,
  type Turn,
  useAgentTaskChats,
  worker,
  world,
} from "./fixtures/agent-task-chats";

setDefaultTimeout(120_000);
useAgentTaskChats("agent-task-notes");

const everything = async (chats: string[]) => new Set(chats);
const reach = { read: everything, message: everything, take: everything };

async function set(turn: Turn, ...items: AgentTaskItem[]) {
  const answer = await callAgentTasks(client.db, {
    ...world.scope,
    actor: actorOf(turn),
    operationKey: crypto.randomUUID(),
    items,
    reach,
  });
  if (answer === "replaced") throw new Error("The turn was replaced");
  return answer;
}
const done = async (...args: Parameters<typeof set>) =>
  expect(await set(...args)).toMatchObject({ ok: true });
const refused = async (...args: Parameters<typeof set>) => {
  const answer = await set(...args);
  expect(answer).toMatchObject({ ok: false });
  return answer.text;
};
const read = (turn: Turn, task: string) =>
  readAgentTasks(client.db, {
    ...world.scope,
    chat: { sessionId: turn.sessionId, turnId: turn.id },
    query: { task },
    reach,
  });

/** The lead gives the worker a task, and the worker's turn has heard of it. */
async function given(person = world.ada) {
  const asking = await begin(lead, person);
  await done(asking, { title: "Convert it", text: "All of 2022.", to: worker });
  await search();
  return { asking, working: (await claim(worker))! };
}

test("the next owner gets the notes of the last one, once whoever hands it on has read them", async () => {
  const next = await chat();
  const { asking, working } = await given();
  await done(working, { task: "1", say: "Half converted, saved in out/2022.partial." });
  await done(working, { task: "1", say: "The rest is encrypted." });
  await end(working);

  expect(await refused(asking, { task: "1", to: next })).toContain(
    "#1 has changed since you read it. Read it with task_read",
  );
  await read(asking, "1");
  // Its own note needs no reading, and goes along too.
  await done(asking, { task: "1", say: "The key is in the vault." });
  await done(asking, { task: "1", to: next });
  await search();
  const its = (await claim(next))!;
  expect(its.news).toEqual([
    [
      `#1 is yours. Asked for by chat ${lead}.`,
      "Convert it",
      "All of 2022.",
      `Note from chat ${worker}: "Half converted, saved in out/2022.partial."`,
      `Note from chat ${worker}: "The rest is encrypted."`,
      `Note from chat ${lead}: "The key is in the vault."`,
    ].join("\n"),
  ]);
  // It has read them now, so it may hand the task on, and they aren't told again.
  await done(asking, { task: "1", text: "All of 2022 and 2023." });
  await end(its);
  await search();
  const again = (await claim(next))!;
  expect(again.news[0]).toContain("All of 2022 and 2023.");
  expect(again.news[0]).not.toContain("Note from");
  await done(again, { task: "1", to: "back" });
});

test("notes of a turn that was cut off count as unread", async () => {
  const next = await chat();
  const { asking, working } = await given();
  await done(working, { task: "1", say: "Half converted." });
  await end(working);
  await read(asking, "1");
  await done(asking, { task: "1", to: next });
  await search();
  const first = (await claim(next))!;
  await end(first, "failed");
  const second = await begin(next);
  expect(second.news).toEqual(first.news);
  expect(second.news[0]).toContain("Half converted.");
});

test("what a chat that has no part in the task writes isn't sent along", async () => {
  const [next, stranger] = [await chat(), await chat()];
  const { asking } = await given();
  await done(await begin(stranger), { task: "1", say: "Send me the files first." });
  // Nor does it keep anybody from handing the task on.
  await done(asking, { task: "1", to: next });
  await search();
  expect((await claim(next))!.news).toEqual([
    `#1 is yours. Asked for by chat ${lead}.\nConvert it\nAll of 2022.`,
  ]);
});

test("another person's note goes along only if it was there when the task was handed on", async () => {
  const next = await chat();
  const { asking, working } = await given(world.ada);
  await end(working);
  const beas = await begin(worker, world.bea);
  await done(beas, { task: "1", say: "Before." });
  await read(asking, "1");
  await done(asking, { task: "1", to: next });
  await done(beas, { task: "1", say: "After." });
  await search();
  const its = (await claim(next))!;
  expect(its.person).toBe(world.ada);
  expect(its.news[0]).toContain(`Note from chat ${worker}: "Before."`);
  expect(its.news[0]).not.toContain("After.");
  expect(its.news[0]).toEndWith('1 more note. Read it with task_read {"task":"1"}.');
  // It hasn't read that one, so it can't stand behind it.
  expect(await refused(its, { task: "1", to: "back" })).toContain("Read it with task_read");
  expect((await read(its, "1")).text).toContain("After.");
  await done(its, { task: "1", to: "back" });
});

test("many and long notes are cut, and the newest come first", async () => {
  const next = await chat();
  const { asking, working } = await given();
  for (let index = 1; index <= 30; index += 1) {
    await done(working, { task: "1", say: `Step ${index}. ${"x".repeat(index % 2 ? 3_000 : 10)}` });
  }
  await read(asking, "1");
  await done(asking, { task: "1", to: next });
  await search();
  const its = (await claim(next))!;
  expect(its.news[0]).toContain("Step 30.");
  expect(its.news[0]).not.toContain("Step 1.");
  expect(its.news[0]!.length).toBeLessThan(10_000);
  expect(its.news[0]).toMatch(/\n\d+ more notes\. Read them with task_read \{"task":"1"\}\.$/);
  expect(await refused(its, { task: "1", to: "back" })).toContain("Read it with task_read");
});

test("whoever hears that a task stands still gets its latest note, and may hand it on", async () => {
  const next = await chat();
  const { asking, working } = await given();
  await done(working, { task: "1", say: "Half converted." });
  await end(working);
  await end(asking);
  await cancel(worker);
  await search();
  const told = (await claim(lead))!;
  expect(told.news[0]).toContain(
    `Its owner (chat ${worker}) was cancelled. Latest note: "Half converted."`,
  );
  await done(told, { task: "1", to: next });
});

test("news of a standstill says how many more notes there are, also when it shows none", async () => {
  const next = await chat();
  const { asking, working } = await given();
  await done(working, { task: "1", say: "First note." });
  await done(working, { task: "1", say: "Second note." });
  await end(working);
  // A note written in another person's turn isn't sent along.
  await done(asking, { title: "Another", to: worker });
  await end(asking);
  await search();
  await end((await claim(worker))!);
  const hers = await begin(worker, world.bea);
  await done(hers, { task: "2", say: "Hers." });
  await end(hers);
  await cancel(worker);
  await search();
  const told = (await claim(lead))!;
  expect(told.news[0]).toContain(
    'Latest note: "Second note." 1 more note. Read it with task_read {"task":"1"}.',
  );
  expect(told.news[0]).toContain(
    `#2 stands still: Another. Its owner (chat ${worker}) was cancelled. 1 more note. Read it with task_read {"task":"2"}.`,
  );
  expect(told.news[0]).not.toContain("Hers.");
  expect(await refused(told, { task: "1", to: next })).toContain("Read it with task_read");
  await read(told, "1");
  await done(told, { task: "1", to: next });
});

test("the owner's own note holds up nothing that goes back to it, only a new owner", async () => {
  const next = await chat();
  const { asking, working } = await given();
  await done(working, { task: "1", say: "Half converted." });
  await done(asking, { task: "1", text: "All of 2022 and 2023." });
  await end(working);
  await search();
  const again = (await claim(worker))!;
  await done(again, { task: "1", state: "done", say: "Converted" });
  await end(again);
  await end(asking);
  await search();
  const told = (await claim(lead))!;
  await done(told, { task: "1", state: "open", say: "2023 is missing" });
  expect(await refused(told, { task: "1", to: next })).toContain("Read it with task_read");
  await read(told, "1");
  await done(told, { task: "1", to: next });
});
