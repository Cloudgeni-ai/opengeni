// One call of `task_set` from a chat's running turn: what it creates and changes,
// that it is all or nothing and safe to repeat, and what its refusals say.
import { expect, setDefaultTimeout, test } from "bun:test";
import { type AgentTaskItem, type AgentTaskReach, callAgentTasks } from "../src";
import { agentTaskNumber } from "../src/agent-tasks/reach";
import {
  actorOf,
  begin,
  cancel,
  chat,
  claim,
  client,
  end,
  idle,
  lead,
  search,
  shared,
  states,
  tasksOn,
  type Turn,
  useAgentTaskChats,
  worker,
  world,
} from "./fixtures/agent-task-chats";

setDefaultTimeout(120_000);
useAgentTaskChats("agent-task-call");

const everything = async (chats: string[]) => new Set(chats);
const nothing = async () => new Set<string>();

async function call(
  turn: Turn,
  items: AgentTaskItem[],
  { reach = {}, key = crypto.randomUUID() }: { reach?: Partial<AgentTaskReach>; key?: string } = {},
) {
  const answer = await callAgentTasks(client.db, {
    ...world.scope,
    actor: actorOf(turn),
    operationKey: key,
    items,
    reach: { read: everything, message: everything, take: everything, ...reach },
  });
  if (answer === "replaced") throw new Error("The turn was replaced");
  return answer;
}
const done = async (...args: Parameters<typeof call>) => {
  const answer = await call(...args);
  expect(answer).toMatchObject({ ok: true });
  return answer.text;
};
const refused = async (...args: Parameters<typeof call>) => {
  const answer = await call(...args);
  expect(answer).toMatchObject({ ok: false });
  return answer.text.replace(/^Nothing was changed\. /, "");
};

const rows = () => shared!.admin<
  { number: number; title: string; owner: string | null; above: number | null; needs: number[] }[]
>`select t.number, t.title, t.owner_session_id as owner, above.number as above,
    array(select o.number from agent_task_needs n join agent_tasks o on o.id = n.needs_task_id
      where n.task_id = t.id order by o.number) as needs
  from agent_tasks t join agent_task_groups g on g.id = t.group_id
  left join agent_tasks above on above.id = g.under_task_id
  where t.workspace_id = ${world.scope.workspaceId} order by t.number`;
const counts = async () =>
  (
    await shared!.admin<{ needs: number; under: number }[]>`select open_needs as needs,
      open_under as under from agent_tasks where workspace_id = ${world.scope.workspaceId}
      order by number`
  ).map(({ needs, under }) => [needs, under]);

/** The worker's next turn, which has read what was given to it. */
async function read(asking: Turn, sessionId = worker) {
  await end(asking);
  await idle(asking.sessionId);
  await search();
  return (await claim(sessionId))!;
}

test("a number is taken with and without #", () => {
  for (const ref of ["120", "#120", " #120 ", "#0120"]) expect(agentTaskNumber(ref)).toBe(120);
  for (const ref of ["", "#", "0", "-1", "1.5", "12a", "https://x.no/120", "# 120"]) {
    expect(agentTaskNumber(ref)).toBeNull();
  }
});

test("every field that names a task takes 1 and #1", async () => {
  const turn = await begin(lead);
  expect(await done(turn, [{ title: "Top" }])).toBe("Created #1.");
  await done(turn, [
    { title: "Part", under: "1" },
    { title: "Part", under: "#1" },
  ]);
  await done(turn, [{ title: "Later", under: "1", needs: ["2", "#3"] }]);
  await done(turn, [
    { task: "2", title: "First" },
    { task: "#3", title: "Second" },
  ]);
  await done(turn, [{ title: "Other", under: "#1" }]);
  await done(turn, [{ task: "#5", under: "4" }]);
  await done(turn, [{ task: "5", under: "#1", needs: ["#2"] }]);
  expect(await rows()).toMatchObject([
    { number: 1, above: null },
    { title: "First", above: 1 },
    { title: "Second", above: 1 },
    { title: "Later", above: 1, needs: [2, 3] },
    { title: "Other", above: 1, needs: [2] },
  ]);
  expect(await counts()).toEqual([
    [0, 4],
    [0, 0],
    [0, 0],
    [2, 0],
    [1, 0],
  ]);
});

test("one call makes a plan: groups, needs in any order, and tasks under new ones", async () => {
  const turn = await begin(lead);
  const text = await done(turn, [
    { key: "check", title: "Check", to: worker, needs: ["build"], under: "all" },
    { key: "build", title: "Build", to: worker, under: "all" },
    { key: "all", title: "All of it" },
  ]);
  expect(text).toBe("Created #1.\nCreated #2 to #3, in the order given, under #1.");
  expect(await rows()).toMatchObject([
    { title: "All of it", owner: lead, above: null },
    { title: "Check", owner: worker, above: 1, needs: [3] },
    { title: "Build", owner: worker, above: 1, needs: [] },
  ]);
  const next = await read(turn);
  expect(next.news).toHaveLength(1);
  expect(next.news[0]).toContain("#3 is yours.");
  expect(next.news[0]).not.toContain("#2 is yours.");
});

test("a key gives the task it named before, only in the same chat", async () => {
  const turn = await begin(lead);
  await done(turn, [{ key: "https://x.no/1", title: "First" }]);
  expect(await done(turn, [{ key: "https://x.no/1", title: "Again" }])).toBe(
    'You already have "https://x.no/1" as #1 (open), and nothing in it was changed. To change it, give its number in task.',
  );
  await done(turn, [{ task: "https://x.no/1", text: "More" }]);
  const other = await begin(worker);
  expect(await refused(other, [{ task: "https://x.no/1", say: "Hi" }])).toBe(
    'There is no task with the key "https://x.no/1" that you can see. Find the number with task_read.',
  );
  await done(other, [{ key: "https://x.no/1", title: "Mine" }]);
  expect((await rows()).map((row) => row.title)).toEqual(["First", "Mine"]);
});

test("a new task goes under the only one the chat owns, and says so when there are several", async () => {
  const turn = await begin(lead);
  await done(turn, [{ title: "Top" }]);
  expect(await done(turn, [{ title: "Part", to: worker }])).toBe("Created #2, under #1.");
  await shared!.admin`update agent_tasks set owner_session_id = ${lead} where number = 2
    and workspace_id = ${world.scope.workspaceId}`;
  expect(await done(turn, [{ title: "Loose", to: worker }])).toBe(
    "Created #3.\nYou own several tasks (#1, #2), so tasks without under are part of none. To place one, set under on it.",
  );
});

test("a repeated call answers the same and changes nothing more, also when it was refused", async () => {
  const turn = await begin(lead);
  const key = crypto.randomUUID();
  const items = [{ title: "Once", to: worker }];
  const first = await done(turn, items, { key });
  expect(await done(turn, items, { key })).toBe(first);
  expect(await rows()).toHaveLength(1);
  await expect(call(turn, [{ title: "Else" }], { key })).rejects.toThrow();

  const again = crypto.randomUUID();
  const missing = await refused(turn, [{ task: "2", say: "Hi" }], { key: again });
  await done(turn, [{ title: "Two" }]);
  expect(await refused(turn, [{ task: "2", say: "Hi" }], { key: again })).toBe(missing);
});

test("a turn that has ended changes nothing", async () => {
  const turn = await begin(lead);
  await end(turn);
  const late = callAgentTasks(client.db, {
    ...world.scope,
    actor: actorOf(turn),
    operationKey: "late",
    items: [{ title: "Late" }],
    reach: { read: everything, message: everything, take: everything },
  });
  expect(await late).toBe("replaced");
  expect(await rows()).toHaveLength(0);
});

test("all or nothing, and the refusal names the item", async () => {
  const turn = await begin(lead);
  await done(turn, [{ title: "One", to: worker }]);
  expect(
    (await call(turn, [{ title: "Two" }, { task: "#1", title: "New" }, { task: "7", say: "x" }]))
      .text,
  ).toBe(
    "Nothing was changed. Item 3: There is no task #7 that you can see. Find the number with task_read.",
  );
  expect(await rows()).toMatchObject([{ title: "One" }]);
});

test("a task is hidden like one that doesn't exist, and rights are asked outside the call", async () => {
  const turn = await begin(lead);
  const other = await chat();
  await done(turn, [{ title: "Secret", to: worker }]);
  const third = await begin(other, world.bea);
  const asked: string[][] = [];
  const mayRead = async (chats: string[]) => (asked.push(chats), new Set<string>());
  expect(await refused(third, [{ task: "1", say: "Hi" }], { reach: { read: mayRead } })).toBe(
    "There is no task #1 that you can see. Find the number with task_read.",
  );
  expect(asked.flat().sort()).toEqual([lead, worker].sort());
  await done(third, [{ task: "1", say: "Hi" }]);
  // Whom to tell is said only if the chat may see that one.
  const seesOwner = { reach: { read: async () => new Set([worker]) } };
  const seesAsker = { reach: { read: async () => new Set([lead]) } };
  const change =
    "Only a chat that asked for #1 may change its title, text, needs or place, or open it again.";
  expect(await refused(third, [{ task: "1", title: "Mine" }], seesAsker)).toBe(
    `${change} If something should change, tell chat ${lead} with session_queue_message.`,
  );
  expect(await refused(third, [{ task: "1", title: "Mine" }], seesOwner)).toBe(change);
  expect(await refused(third, [{ task: "1", to: "me" }], seesAsker)).toBe(
    `Only the owner of #1 or a chat that asked for it may give it on. If another chat should have it, tell chat ${lead} with session_queue_message.`,
  );
  const drop: AgentTaskItem = { task: "1", state: "dropped", say: "No" };
  expect(await refused(third, [drop], seesAsker)).toBe(
    `Only the owner of #1 or a chat that asked for it may drop it. If you think it should be dropped, tell chat ${lead} with session_queue_message.`,
  );
  const close: AgentTaskItem = { task: "1", state: "done", say: "Yes" };
  expect(await refused(third, [close], seesOwner)).toBe(
    `#1 isn't yours, so you can't close it as done. Chat ${worker} owns it. If you have a result, send it to that chat with session_queue_message.`,
  );
  expect(await refused(third, [close], seesAsker)).toBe(
    "#1 isn't yours, so you can't close it as done.",
  );
  expect(await refused(third, [{ title: "Part", under: "1" }])).toStartWith("Only the owner of #1");
});

test("the owner settles, whoever asked opens it again, and it goes back or on", async () => {
  const asking = await begin(lead);
  await done(asking, [{ title: "Fix it", to: worker }]);
  const turn = await read(asking);
  expect(await refused(turn, [{ task: "1", state: "done" }])).toBe(
    "To close #1 as done, give the result in say.",
  );
  await done(turn, [{ task: "1", say: "Half done" }]);
  await done(turn, [{ task: "#1", state: "done", say: "Fixed" }]);
  expect(await refused(turn, [{ task: "1", state: "done", say: "Fixed" }])).toStartWith(
    "#1 is already done.",
  );
  expect(await states()).toEqual(["done"]);

  const told = await read(turn, lead);
  expect(told.news[0]).toContain('#1 done: Fix it. "Fixed"');
  expect(await refused(told, [{ task: "1", state: "open" }])).toBe(
    "To open #1 again, give what is missing in say.",
  );
  await done(told, [{ task: "1", state: "open", say: "A test" }]);
  expect(await refused(told, [{ task: "1", state: "open", say: "A test" }])).toStartWith(
    "#1 is already open.",
  );
  const again = await read(told);
  // From its owner that is a note.
  await done(again, [{ task: "1", state: "open", say: "On it" }]);
  expect(await refused(again, [{ task: "1", state: "open" }])).toStartWith("Nothing to change");
  expect(again.news[0]).toContain('Opened again: "A test"');
  await done(again, [{ task: "1", to: "back", say: "No access" }]);
  expect(await rows()).toMatchObject([{ owner: lead }]);
  const [log] = await shared!
    .admin`select array_agg(kind || coalesce(': ' || say, '') order by id) as lines
    from agent_task_log where workspace_id = ${world.scope.workspaceId}`;
  expect(log!.lines).toEqual([
    "created",
    "note: Half done",
    "done: Fixed",
    "reopened: A test",
    "note: On it",
    "given: No access",
  ]);
});

test("done waits for what is open, and for results the owner hasn't read", async () => {
  const turn = await begin(lead);
  await done(turn, [{ title: "Top" }]);
  await done(turn, [
    { title: "A", to: worker },
    { title: "B", to: worker },
  ]);
  expect(await refused(turn, [{ task: "1", state: "done", say: "All" }])).toBe(
    "#1 still waits for #2 and #3. End your turn and you are told when they are settled, or drop those that aren't needed.",
  );
  await search();
  const other = (await claim(worker))!;
  await done(other, [
    { task: "2", state: "done", say: "A is fine" },
    { task: "3", state: "dropped", say: "B is gone" },
  ]);
  const key = crypto.randomUUID();
  // The top task isn't closed, nor is what came with it in the same call.
  const items: AgentTaskItem[] = [
    { title: "More", under: "1", key: "more" },
    { task: "more", state: "dropped", say: "Not needed" },
    { task: "1", state: "done", say: "All" },
  ];
  const text = await refused(turn, items, { key });
  expect(text).toStartWith(
    "Item 3: #1 isn't closed, because you hadn't read these results under it.",
  );
  expect(text).toContain('#3 dropped: B. "B is gone"');
  expect(text).toContain('#2 done: A. "A is fine"');
  expect(await refused(turn, items, { key })).toBe(text);
  expect(await states()).toEqual(["open", "done", "dropped"]);
  await done(turn, [{ task: "1", state: "done", say: "All" }]);
});

test("circles are refused with the tasks in them", async () => {
  const turn = await begin(lead);
  expect(
    await refused(turn, [
      { key: "a", title: "A", needs: ["b"] },
      { key: "b", title: "B", needs: ["a"] },
      { title: "C", needs: ["a"] },
    ]),
  ).toMatch(/^"[ab]" and "[ab]" would wait for each other/);
  expect(
    await refused(turn, [
      { key: "a", title: "A", under: "b" },
      { key: "b", title: "B", under: "a" },
    ]),
  ).toMatch(/^"a" and "b" would wait for each other/);
  await done(turn, [
    { key: "top", title: "Top" },
    { key: "part", title: "Part", under: "top" },
  ]);
  await done(turn, [{ title: "Last", under: "1", needs: ["2"] }]);
  expect(await refused(turn, [{ task: "2", needs: ["3"] }])).toMatch(/^#[23] and #[23] would wait/);
  expect(await refused(turn, [{ task: "2", needs: ["#1"] }])).toMatch(/^#.*#1.* would wait/);
  expect(await refused(turn, [{ task: "1", under: "3" }])).toBe(
    "#1 and #3 would wait for each other and never end. Leave out one of the needs, or choose another task in under.",
  );
  expect(await refused(turn, [{ task: "1", under: "1" }])).toStartWith("#1 can't need itself");
  expect(await refused(turn, [{ task: "1", needs: ["1"] }])).toStartWith("#1 can't need itself");
  expect(await counts()).toEqual([
    [0, 2],
    [0, 0],
    [1, 0],
  ]);
});

test("needs are the whole list, and what is taken out lets the owner go on", async () => {
  const turn = await begin(lead);
  await done(turn, [
    { key: "a", title: "A" },
    { key: "b", title: "B" },
    { key: "c", title: "C", to: worker, needs: ["a", "b"] },
  ]);
  await done(turn, [{ task: "c", needs: ["b", "#2"] }]);
  expect(await counts()).toEqual([
    [0, 0],
    [0, 0],
    [1, 0],
  ]);
  await search();
  expect(await claim(worker)).toBeNull();
  await done(turn, [{ task: "c", needs: [] }]);
  expect(await rows()).toMatchObject([{}, {}, { needs: [] }]);
  await search();
  expect((await claim(worker))!.news[0]).toContain("#3 is yours.");
});

test("what a new task may not say, and whom it can go to", async () => {
  const turn = await begin(lead);
  const gone = await chat();
  await cancel(gone);
  const cases: [AgentTaskItem, string, Partial<AgentTaskReach>?][] = [
    [{ text: "x" }, "A new task needs a title."],
    [{ title: " " }, "A new task needs a title."],
    [{ title: "x", state: "done", say: "y" }, "A new task can't start as done or dropped"],
    [{ title: "x", say: "y" }, "A new task can't start as done or dropped"],
    [{ title: "x", key: "#12" }, "A key can't be only a number"],
    [{ title: "x", to: "back" }, 'A new task can\'t go "back".'],
    [{ title: "x", to: "Kari" }, "There is no chat Kari"],
    [{ title: "x", to: worker }, `There is no chat ${worker}`, { message: nothing }],
    [{ title: "x", to: gone }, `Chat ${gone} is archived or cancelled`],
    [{ title: "x", under: "5" }, "There is no task #5"],
    [{ title: "x", needs: ["y"] }, 'There is no task with the key "y"'],
  ];
  for (const [item, text, reach] of cases) {
    expect(await refused(turn, [item], { reach: reach ?? {} })).toStartWith(text);
  }
  expect(
    await refused(turn, [
      { title: "x", key: "k" },
      { title: "y", key: "k" },
    ]),
  ).toBe('Item 2: Two new tasks in this call have the key "k". Give each its own key.');
  await done(turn, [{ title: "x" }]);
  expect(await refused(turn, [{ task: "1" }])).toStartWith("Nothing to change was given for #1.");
  expect(await refused(turn, [{ task: "1", key: "k", say: "x" }])).toStartWith(
    "A task keeps the key",
  );
  expect(await refused(turn, [{ task: "1", state: "done", say: "x", title: "y" }])).toStartWith(
    "Closing #1 can't be combined",
  );
  expect(await refused(turn, [{ task: "1", to: "back" }])).toStartWith("You asked for #1 yourself");
  const many = Array.from({ length: 101 }, () => ({ task: "1", say: "x" }));
  expect(await refused(turn, many)).toStartWith("One call can change at most 100");
  await tasksOn(false);
  expect(await refused(turn, [{ title: "x" }])).toStartWith("Tasks are turned off");
});

test("1,000 tasks that need each other are made in one call", async () => {
  const turn = await begin(lead);
  const items = Array.from({ length: 1_000 }, (_, at) => ({
    key: `k${at}`,
    title: `Part ${at}`,
    to: worker,
    needs: Array.from({ length: Math.min(at, 50) }, (_none, back) => `k${at - 1 - back}`),
  }));
  const from = Date.now();
  expect(await done(turn, items)).toBe("Created #1 to #1000, in the order given.");
  console.log(`1,000 tasks with 48,725 needs: ${Date.now() - from} ms`);
  expect((await counts()).at(-1)).toEqual([50, 0]);
});

test("1,000 ordinary tasks are made in one call", async () => {
  const turn = await begin(lead);
  const items = Array.from({ length: 1_000 }, (_, at) => ({ title: `Part ${at}`, to: worker }));
  const from = Date.now();
  await done(turn, items);
  console.log(`1,000 tasks: ${Date.now() - from} ms`);
});

test("a circle through many tasks is found", async () => {
  const turn = await begin(lead);
  await done(
    turn,
    [1, 2, 3, 4].map((at) => ({
      key: `k${at}`,
      title: "x",
      needs: at > 1 ? [`k${at - 1}`] : ([] as string[]),
    })),
  );
  const text = await refused(turn, [{ task: "k1", needs: ["k4"] }]);
  for (const at of [1, 2, 3, 4]) expect(text).toContain(`#${at}`);
});

test("a task that comes after the chat's only one isn't put under it", async () => {
  const turn = await begin(lead);
  await done(turn, [{ title: "Now" }]);
  expect(await done(turn, [{ title: "After", needs: ["1"], to: worker }])).toBe("Created #2.");
  // Through another task, a new one, and a new one under it.
  await done(turn, [
    { title: "Then", needs: ["2"], to: worker },
    { title: "Last", needs: ["all"], to: worker },
    { title: "All", key: "all", to: worker },
    { title: "Part", under: "all", needs: ["1"], to: worker },
    { title: "On the way", key: "way", to: worker },
    { title: "Also", needs: ["way"], to: worker },
  ]);
  const above = Object.fromEntries((await rows()).map((row) => [row.title, row.above]));
  const all = (await rows()).find((row) => row.title === "All")!.number;
  expect(above).toEqual({
    Now: null,
    After: null,
    Then: null,
    Last: null,
    All: null,
    Part: all,
    "On the way": 1,
    Also: 1,
  });
});

test("every item with a fault is told of at once, and what builds on it is left out", async () => {
  const turn = await begin(lead);
  await done(turn, [{ title: "One", to: worker }]);
  expect(
    await refused(turn, [
      { key: "a", title: "A", to: "Kari" },
      { title: "B", under: "a" },
      { task: "a", text: "More" },
      { task: "1", state: "done" },
      { task: "1", state: "dropped", say: "No" },
      { task: "9", say: "x" },
    ]),
  ).toBe(
    [
      "3 things need fixing:",
      'Item 1: There is no chat Kari that you can give a task to. Use a session ID from sessions_list, "me" or "back".',
      "Item 4: To close #1 as done, give the result in say.",
      "Item 6: There is no task #9 that you can see. Find the number with task_read.",
    ].join("\n"),
  );
  const many = await refused(
    turn,
    Array.from({ length: 25 }, () => ({ text: "x" })),
  );
  expect(many.split("\n")).toHaveLength(22);
  expect(many).toStartWith("25 things need fixing:\nItem 1: ");
  expect(many).toEndWith("\n5 more aren't shown.");
  await done(turn, [{ task: "1", state: "dropped", say: "No" }]);
  expect(
    (
      await refused(turn, [
        { title: "A", under: "1", key: "a" },
        { title: "B", under: "1" },
        { title: "C", under: "a" },
        { title: "D", to: worker },
      ])
    ).split("\n"),
  ).toEqual([
    "2 things need fixing:",
    expect.stringMatching(/^Item 1: #1 is settled/),
    expect.stringMatching(/^Item 2: #1 is settled/),
  ]);
  expect(await rows()).toHaveLength(1);
});

test("the results of several tasks that weren't read come with one refusal", async () => {
  const turn = await begin(lead);
  await done(turn, [
    { key: "a", title: "A" },
    { key: "b", title: "B" },
    { title: "Under A", under: "a", to: worker },
    { title: "Under B", under: "b", to: worker },
  ]);
  await search();
  const other = (await claim(worker))!;
  await done(other, [
    { task: "3", state: "done", say: "A is fine" },
    { task: "4", state: "done", say: "B is fine" },
  ]);
  const items: AgentTaskItem[] = [
    { task: "a", state: "done", say: "All" },
    { task: "b", state: "done", say: "All" },
  ];
  const text = await refused(turn, items);
  expect(text).toStartWith("2 things need fixing:\nItem 1: #1 isn't closed");
  expect(text).toContain('"A is fine"');
  expect(text).toContain('"B is fine"');
  await done(turn, items);
});

test("a refusal names new tasks by key or title, and no task the chat can't open", async () => {
  const turn = await begin(lead);
  await done(turn, [{ title: "Top" }]);
  expect(
    await refused(turn, [
      { title: "Long way", under: "1", key: "k", to: worker },
      { title: "Plain", under: "k", to: worker },
      { task: "k", state: "dropped" },
    ]),
  ).toBe('Item 3: To drop "k", give the reason in say.');
  expect(
    await refused(turn, [
      { title: "Plain", under: "1" },
      { task: "1", needs: ["1"] },
    ]),
  ).toBe("Item 2: #1 can't need itself or be part of itself. Leave that out.");
  expect(
    await refused(turn, [
      { title: "Plain", under: "1", to: worker },
      { task: "1", state: "done", say: "x" },
    ]),
  ).toStartWith('Item 2: #1 still waits for "Plain".');

  // #1 of the lead's needs #2 of the other chat's, which can't open #1.
  const other = await begin(await chat(), world.bea);
  await done(other, [{ title: "Hers" }]);
  await done(turn, [{ task: "1", needs: ["2"] }]);
  await done(turn, [{ title: "Later", key: "later", to: other.sessionId, needs: ["1"] }]);
  const nobody = { reach: { read: nothing } };
  expect(await refused(other, [{ task: "2", needs: ["1"] }], nobody)).toStartWith(
    "There is no task #1",
  );
  const circle = await refused(other, [{ task: "2", needs: ["3"] }], nobody);
  expect(circle).toContain("a task you can't open");
  expect(circle).toContain("#2");
  expect(circle).not.toContain("#1");
});

test("a task doesn't go back to a chat that is closed", async () => {
  const turn = await begin(lead);
  await done(turn, [{ title: "Fix it", to: worker }]);
  const its = await read(turn);
  await cancel(lead);
  expect(await refused(its, [{ task: "1", to: "back", say: "No access" }])).toBe(
    `Chat ${lead} is archived or cancelled, so it can't take a task. Give it to another chat.`,
  );
});

test("empty strings and NUL characters count as not given", async () => {
  const turn = await begin(lead);
  expect(
    await done(turn, [
      { task: "", key: "", title: "One\0", text: "\0", to: "", under: "", needs: [""], say: "" },
    ]),
  ).toBe("Created #1.");
  await done(turn, [{ title: "Two", under: "\0#1", key: "k\0" }]);
  await done(turn, [{ task: "k", needs: [""], title: "", say: "\0Hi" }]);
  expect(await rows()).toMatchObject([
    { title: "One", above: null },
    { title: "Two", above: 1 },
  ]);
  expect(await refused(turn, [{ title: "\0" }])).toStartWith("A new task needs a title.");
  expect(await refused(turn, [{ task: "1", say: "\0" }])).toStartWith("Nothing to change");
});

test("1,000 new tasks that need the same 50 don't hold others up", async () => {
  const turn = await begin(lead);
  await done(turn, [{ title: "Top" }]);
  await done(
    turn,
    Array.from({ length: 50 }, (_, at) => ({ title: `Base ${at}`, to: worker })),
  );
  const needs = Array.from({ length: 50 }, (_, at) => `${at + 2}`);
  const from = Date.now();
  await done(
    turn,
    Array.from({ length: 1_000 }, (_, at) => ({ title: `Part ${at}`, to: worker, needs })),
  );
  const took = Date.now() - from;
  console.log(`1,000 tasks that need the same 50: ${took} ms`);
  expect((await counts()).at(-1)).toEqual([50, 0]);
});

test("a chat without the tools of tasks isn't given one, also when it goes back to it", async () => {
  const cant = (who: string) => ({
    take: async (chats: string[]) => new Set(chats.filter((id) => id !== who)),
  });
  const text = (who: string) =>
    `Chat ${who} can't take tasks. Send it a message with session_queue_message instead.`;
  const asking = await begin(lead);
  const give = [{ title: "Look it up", to: worker }];
  expect(await refused(asking, give, { reach: cant(worker) })).toBe(text(worker));
  await done(asking, give);
  await end(asking);
  await search();
  const working = (await claim(worker))!;
  const back = [{ task: "1", to: "back" }];
  expect(await refused(working, back, { reach: cant(lead) })).toBe(text(lead));
  await done(working, back);
  expect((await rows())[0]!.owner).toBe(lead);
});

test("a call asks about all the chats it names at once", async () => {
  const owners = [await chat(), await chat(), await chat(), await chat()];
  for (const owner of owners) await done(await begin(owner), [{ title: "Theirs" }]);
  const asked: string[][] = [];
  const mayRead = async (chats: string[]) => {
    asked.push(chats);
    return new Set(chats);
  };
  const items = owners.map((_, at) => ({ task: `${at + 1}`, state: "done" as const, say: "Yes" }));
  const text = await refused(await begin(lead), items, { reach: { read: mayRead } });
  for (const owner of owners) expect(text).toContain(`Chat ${owner} owns it.`);
  expect(asked).toHaveLength(1);
  expect(new Set(asked[0])).toEqual(new Set(owners));
});
