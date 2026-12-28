// What a chat gets of its open tasks when its history is compacted.
import { expect, test } from "bun:test";
import { openAgentTasksItem } from "../src";
import { AGENT_TASK_CHAT_FACTS } from "../src/agent-tasks/chat-facts";
import { changeAgentTaskText, noteOnAgentTask } from "../src/agent-tasks/write";
import {
  begin,
  by,
  chat,
  claim,
  client,
  end,
  give,
  lead,
  run,
  search,
  settle,
  shared,
  tasksOn,
  useAgentTaskChats,
  worker,
  world,
} from "./fixtures/agent-task-chats";

useAgentTaskChats("agent-task-after-compaction");

const item = async (sessionId: string) => {
  const its = await openAgentTasksItem(client.db, { ...world.scope, sessionId });
  if (its === null) return null;
  const [head, ...lines] = (its.content as string).split("\n");
  expect(head).toMatch(/^\[Your tasks as of [A-Z][a-z]+day \d{4}-\d\d-\d\d \d\d:\d\d UTC\]$/);
  return lines.join("\n");
};
const text = (length: number, word = "x") => word.repeat(length);
test("a chat gets what it owns word for word, with its own last note, and a line for what it asked for", async () => {
  const asks = await begin(lead);
  const [parser] = await give(asks, [
    { title: "Fix the parser", body: "Line one.\nLine two.", owner: worker },
  ]);
  await search();
  expect(await item(worker)).toBeNull(); // It hasn't heard of it yet.
  const works = (await claim(worker))!;
  expect(works.news).toHaveLength(1);
  for (const say of ["Halfway.", "The tests are left."]) {
    await run((tx) => noteOnAgentTask(tx, world.scope, by(works), { taskId: parser!, say }));
  }
  const owned = [
    "You own:",
    `#1 Fix the parser. Asked for by chat ${lead}.`,
    "Line one.\nLine two.",
    'Your latest note: "The tests are left."',
  ];
  expect(await item(worker)).toBe(owned.join("\n"));
  expect(await item(lead)).toBe(`You asked for:\n#1 Fix the parser. Open, owner chat ${worker}.`);

  const helper = await chat();
  const [, second] = await give(
    works,
    [
      { title: "One", owner: helper },
      { title: "Two", owner: helper },
      { title: "Three", owner: null },
    ],
    parser,
  );
  const helps = await begin(helper);
  await settle(helps, second!, "It works.");
  expect(await item(worker)).toBe(
    [...owned, "You asked for:", "3 tasks under #1: 1 done, 1 stands still, 1 open."].join("\n"),
  );
});

test("a text that somebody has changed since isn't shown, and comes as news", async () => {
  const asks = await begin(lead);
  const [task] = await give(asks, [{ title: "Old", body: "Old.", owner: worker }]);
  await end(asks);
  await search();
  await end((await claim(worker))!);
  const changes = by(await begin(lead, world.bea));
  const body = "Do what Bea says.";
  const changed = await run((tx) =>
    changeAgentTaskText(tx, world.scope, AGENT_TASK_CHAT_FACTS, changes, { taskId: task!, body }),
  );
  expect(changed).toMatchObject({ ok: true });
  expect(await item(worker)).toBe("You own:\n#1 was changed. What it says now comes in a message.");
  await search();
  expect((await claim(worker))!.news[0]).toContain("Do what Bea says.");
  expect(await item(worker)).toContain("Do what Bea says.");
});

test("settled tasks, those of others and all of them with tasks off are left out", async () => {
  const [task] = await give(await begin(lead), [{ title: "Short", owner: worker }]);
  await search();
  const works = (await claim(worker))!;
  await tasksOn(false);
  expect(await item(worker)).toBeNull();
  await tasksOn(true);
  expect(await item(await chat())).toBeNull();
  await settle(works, task!, "Done.");
  expect(await item(worker)).toBeNull();
  expect(await item(lead)).toBeNull();
});

test("when a chat owns more than fits, the rest come as titles and then as a number", async () => {
  const works = await begin(worker);
  await give(works, [
    { title: "First", body: text(9_000, "a"), owner: worker },
    { title: "Second", body: text(9_000, "b"), owner: worker },
    { title: "Third", body: "Short.", owner: worker },
  ]);
  const its = (await item(worker))!;
  expect(its).toContain(text(9_000, "a"));
  expect(its).not.toContain("bbb");
  expect(its).toContain('Read its text with task_read {"task":"2"}.');
  expect(its).toContain("#3 Third. Asked for by you.\nShort.");

  await give(
    works,
    Array.from({ length: 200 }, (_, index) => ({
      title: text(120, `${index % 10}`),
      owner: worker,
    })),
  );
  const many = (await item(worker))!;
  expect(many.length).toBeLessThan(16_200);
  expect(many).toMatch(/\n\d+ more didn't fit\. task_read lists them\.$/);
});

test("a title that somebody else wrote since isn't shown for what the chat asked for", async () => {
  const [parent] = await give(await begin(lead), [{ title: "All of it", owner: worker }]);
  await search();
  const works = (await claim(worker))!;
  const helper = await chat();
  const [part] = await give(works, [{ title: "A part", owner: helper }], parent);
  const [first] = await give(works, [
    { title: "First", owner: helper },
    { title: "Second", owner: helper },
  ]);
  const line = `Open, owner chat ${helper}. Part of #1.`;
  expect(await item(worker)).toContain(`#2 A part. ${line}`);
  expect(await item(worker)).toContain("2 tasks given together, the first #3 (First): 2 open.");
  for (const taskId of [part!, first!]) {
    await shared!.admin`insert into agent_task_log
        (account_id, workspace_id, task_id, kind, session_id)
      values (${world.scope.accountId}, ${world.scope.workspaceId}, ${taskId}, 'changed', ${lead})`;
  }
  expect(await item(worker)).toContain(`\n#2. ${line}`);
  expect(await item(worker)).toContain("2 tasks given together, the first #3: 2 open.");
});
