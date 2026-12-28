// What `task_read` shows a chat, and what it keeps to itself.
import { expect, setDefaultTimeout, test } from "bun:test";
import { type AgentTaskItem, type AgentTaskQuery, callAgentTasks, readAgentTasks } from "../src";
import {
  actorOf,
  begin,
  cancel,
  chat,
  client,
  lead,
  type Turn,
  useAgentTaskChats,
  worker,
  world,
} from "./fixtures/agent-task-chats";

setDefaultTimeout(120_000);
useAgentTaskChats("agent-task-read");

const everything = async (chats: string[]) => new Set(chats);
const nothing = async () => new Set<string>();

async function set(turn: Turn, items: AgentTaskItem[]) {
  const answer = await callAgentTasks(client.db, {
    ...world.scope,
    actor: actorOf(turn),
    operationKey: crypto.randomUUID(),
    items,
    reach: { read: everything, message: everything, take: everything },
  });
  expect(answer).toMatchObject({ ok: true });
}
const look = async (turn: Turn, query: AgentTaskQuery, read = everything) =>
  await readAgentTasks(client.db, {
    ...world.scope,
    chat: { sessionId: turn.sessionId, turnId: turn.id },
    query,
    reach: { read },
  });
const text = async (...args: Parameters<typeof look>) => (await look(...args)).text;

test("a chat lists what it owns and asked for, and one task in full", async () => {
  const turn = await begin(lead);
  await set(turn, [{ title: "Top", text: "All of it" }]);
  await set(turn, [
    { key: "a", title: "A", text: "Do A", to: worker },
    { title: "B", to: worker, needs: ["a"] },
  ]);
  expect(await text(turn, {})).toBe(
    [
      "#1 Top. Open, yours. Waits for 2 tasks.",
      `#2 A. Open, owner chat ${worker}.`,
      `#3 B. Open, owner chat ${worker}. Waits for 1 task.`,
    ].join("\n"),
  );
  await set(turn, [{ task: "a", say: "Mind the gap" }]);
  for (const task of ["2", "#2", "a"]) {
    const shown = (await text(turn, { task })).replaceAll(/\d{4}-\d\d-\d\d \d\d:\d\d UTC/g, "T");
    expect(shown).toBe(
      [
        `#2 A. Open, owner chat ${worker}.`,
        "Asked for by you.",
        "Your key: a",
        "Part of #1 (open).",
        "",
        "Do A",
        "",
        "History:",
        "T, created by you",
        'T, note by you: "Mind the gap"',
      ].join("\n"),
    );
  }
  expect(await text(turn, { task: "3" })).toContain("Needs #2 (open).");
  expect(await text(turn, { task: "1" })).toContain("Under it: 2 open, 0 done, 0 dropped.");
});

test("settled ones are listed when asked for, and what stands still says why", async () => {
  const turn = await begin(lead);
  await set(turn, [
    { title: "A", to: worker },
    { title: "B", to: worker },
  ]);
  await set(turn, [{ task: "1", state: "dropped", say: "No" }]);
  await cancel(worker);
  const b = `#2 B. Open, owner chat ${worker}. Stands still: Its owner (chat ${worker}) was cancelled.`;
  expect(await text(turn, {})).toBe(b);
  expect(await text(turn, { settled: true })).toBe(`#1 A. Dropped, owner chat ${worker}.\n${b}`);
});

test("under gives everything below, and find looks in titles and texts", async () => {
  const turn = await begin(lead);
  await set(turn, [
    { key: "top", title: "Top" },
    { key: "mid", title: "Mid", under: "top" },
    { title: "Low", text: "100% of the_roof", under: "mid" },
  ]);
  expect((await text(turn, { under: "#1" })).split("\n")).toHaveLength(2);
  expect(await text(turn, { under: "3" })).toBe(
    "No open tasks under #3. Set settled to include those that are done or dropped.",
  );
  expect(await text(turn, { find: "ROOF 100%" })).toStartWith("#3 Low.");
  expect(await text(turn, { find: "the%roof" })).toStartWith("No open tasks that you can see");
  // Nothing to look for is as if it wasn't given.
  const mine = await text(turn, {});
  expect(await text(turn, { task: "", under: "\0", find: " ", cursor: "" })).toBe(mine);
});

test("long lists and long histories come in parts", async () => {
  const turn = await begin(lead);
  await set(
    turn,
    Array.from({ length: 150 }, (_, at) => ({ title: `Part ${at}`, to: worker })),
  );
  const first = await text(turn, {});
  expect(first).toEndWith(
    "#100 Part 99. Open, owner chat " + worker + '.\nMore: call again with cursor "100".',
  );
  const rest = (await text(turn, { cursor: "100" })).split("\n");
  expect(rest).toHaveLength(50);
  expect(rest[0]).toStartWith("#101 ");
  expect(await look(turn, { cursor: "x" })).toMatchObject({ ok: false });

  for (const word of ["a", "b", "c"]) await set(turn, [{ task: "1", say: word.repeat(15_000) }]);
  const newest = await text(turn, { task: "1" });
  expect(newest).toContain("ccc");
  expect(newest).not.toContain("aaa");
  const cursor = /cursor "(\d+)"/.exec(newest)![1]!;
  const older = await text(turn, { task: "1", cursor });
  expect(older).toContain("aaa");
  expect(older).toContain("created by you");
  expect(older).not.toContain("ccc");
});

test("a chat isn't told of tasks it can't see", async () => {
  const turn = await begin(lead);
  await set(turn, [{ key: "s", title: "Secret plan", to: worker }]);
  const other = await begin(await chat(), world.bea);
  const missing = await text(other, { task: "7" });
  expect(await text(other, { task: "1" }, nothing)).toBe(missing.replace("#7", "#1"));
  expect(await text(other, { under: "1" }, nothing)).toStartWith("There is no task #1");
  expect(await text(other, { task: "s" })).toStartWith('There is no task with the key "s"');
  expect(await text(other, { find: "secret" }, nothing)).toStartWith(
    "No open tasks that you can see",
  );
  expect(await text(other, { find: "secret" })).toStartWith("#1 Secret plan.");

  await set(other, [{ title: "Mine", needs: ["1"] }]);
  const shown = await text(other, { task: "2" }, nothing);
  expect(shown).toContain("Needs a task you can't open (open).");
  expect(shown).not.toContain("#1");
});

test("a task that was read may be handed on, until it changes", async () => {
  const turn = await begin(lead);
  await set(turn, [{ title: "Top", to: worker }]);
  const owner = await begin(worker);
  const give = async () => {
    const answer = await callAgentTasks(client.db, {
      ...world.scope,
      actor: actorOf(owner),
      operationKey: crypto.randomUUID(),
      items: [{ task: "1", to: lead }],
      reach: { read: everything, message: everything, take: everything },
    });
    if (answer === "replaced") throw new Error("The turn was replaced");
    return answer.text;
  };
  await look(owner, { task: "1" });
  await set(turn, [{ task: "1", text: "Something else" }]);
  expect(await give()).toContain("#1 has changed since you read it. Read it with task_read");
  // With a cursor only the history is shown, and not the text.
  await look(owner, { task: "1", cursor: "999999999" });
  expect(await give()).toContain("#1 has changed since you read it.");
  await look(owner, { task: "1" });
  expect(await give()).toBe("Changed #1.");
});
