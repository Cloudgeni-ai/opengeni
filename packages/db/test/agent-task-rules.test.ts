import { describe, expect, test } from "bun:test";
import {
  askerItem,
  groupMoves,
  groupNews,
  problemsAreDue,
  untoldItem,
  type TaskFacts,
} from "../src/agent-tasks/rules";
import { playAgentTasks } from "./fixtures/agent-task-play";
import { TASK_FAULTS, TaskWorld } from "./fixtures/agent-task-world";

const task = (facts: Partial<TaskFacts> = {}): TaskFacts => ({
  id: "1",
  state: "open",
  settledRevision: 0,
  ownerEpoch: 1,
  owner: "goes",
  waitsForNeed: false,
  waitsForUnder: false,
  askerEpoch: 0,
  askerTold: null,
  ...facts,
});

describe("what one task has to say to its asker", () => {
  test("nothing while its owner can go on, or waits for a person", () => {
    expect(askerItem(task())).toBeNull();
    expect(askerItem(task({ owner: "person" }))).toBeNull();
  });

  test("a result, a drop, a stop and a free task, and only the bad ones are problems", () => {
    expect(askerItem(task({ state: "done", settledRevision: 1 }))).toMatchObject({
      key: "0/done:1",
      problem: false,
    });
    expect(askerItem(task({ state: "dropped", settledRevision: 3 }))).toMatchObject({
      key: "0/dropped:3",
      problem: true,
    });
    expect(askerItem(task({ owner: "stopped" }))).toMatchObject({
      key: "0/stopped:1",
      problem: true,
    });
    expect(askerItem(task({ owner: null }))).toMatchObject({ key: "0/free:1", problem: false });
  });

  test("nothing to act on before what it needs is settled", () => {
    expect(askerItem(task({ owner: null, waitsForNeed: true }))).toBeNull();
    expect(askerItem(task({ owner: "stopped", waitsForNeed: true }))).toBeNull();
  });

  test("a stopped owner with open tasks under it still counts: nobody hears of those", () => {
    expect(askerItem(task({ owner: "stopped", waitsForUnder: true }))?.problem).toBe(true);
  });

  test("the same thing is told once, and again when it or its asker is new", () => {
    const done = task({ state: "done", settledRevision: 1, askerTold: "0/done:1" });
    expect(untoldItem(done)).toBeNull();
    expect(untoldItem({ ...done, askerEpoch: 2 })?.key).toBe("2/done:1");
    expect(untoldItem({ ...done, settledRevision: 3 })?.key).toBe("0/done:3");
  });
});

describe("when a group speaks", () => {
  const items = (problems: number, results = 0) => [
    ...Array.from({ length: problems }, (_, id) => ({ taskId: `p${id}`, key: "x", problem: true })),
    ...Array.from({ length: results }, (_, id) => ({ taskId: `r${id}`, key: "x", problem: false })),
  ];

  test("problems are told at the 1st, 2nd, 4th, 8th and so on", () => {
    const toldAt: number[] = [];
    let told = 0;
    for (let failed = 1; failed <= 1000; failed += 1) {
      if (!problemsAreDue(failed - told, told)) continue;
      toldAt.push(failed);
      told = failed;
    }
    expect(toldAt).toEqual([1, 2, 4, 8, 16, 32, 64, 128, 256, 512]);
  });

  test("a problem doesn't wait for the group, and takes the untold results along", () => {
    const news = groupNews({ untold: items(1, 3), problemsTold: 0, rests: () => false });
    expect(news?.reason).toBe("problems");
    expect(news?.items).toHaveLength(4);
  });

  test("results wait until the group rests", () => {
    const input = { untold: items(0, 3), problemsTold: 0 };
    expect(groupNews({ ...input, rests: () => false })).toBeNull();
    expect(groupNews({ ...input, rests: () => true })?.reason).toBe("rest");
    expect(groupNews({ untold: [], problemsTold: 0, rests: () => true })).toBeNull();
  });

  test("a circle of groups where nothing goes rests, and one task that goes moves them all", () => {
    const links: Record<string, string[]> = { a: ["b"], b: ["c"], c: ["a"] };
    const waitsFor = (group: string) => links[group]!;
    expect(groupMoves("a", { goes: () => false, waitsFor })).toBe(false);
    expect(groupMoves("a", { goes: (group) => group === "c", waitsFor })).toBe(true);
  });
});

describe("hard cases", () => {
  const lead = 0;
  const start = (count: number, chats = 4) => {
    const world = new TaskWorld(chats);
    const top = world.create(lead, null, [{ owner: lead, needs: [] }]).tasks[0]!;
    world.tellOwner(top);
    const group = world.create(
      lead,
      top,
      Array.from({ length: count }, (_, index) => ({
        owner: 1 + (index % (chats - 1)),
        needs: [],
      })),
    );
    for (const under of group.tasks) world.tellOwner(under);
    return { world, top, group };
  };

  test("two chats take the same free task: one gets it", () => {
    const world = new TaskWorld(3);
    const free = world.create(lead, null, [{ owner: null, needs: [] }]).tasks[0]!;
    expect(world.take(free, 1)).toBe(true);
    expect(world.take(free, 2)).toBe(false);
    expect(free.owner).toBe(1);
  });

  test("an answer from an earlier owner, or for an old text, doesn't count", () => {
    const { world, group } = start(1);
    const given = group.tasks[0]!;
    const epoch = given.ownerEpoch;
    world.changeText(given);
    expect(world.settle(1, given, epoch, 1, "done")).toBe("text_changed");
    world.give(given, 2);
    expect(world.settle(1, given, epoch, 2, "done")).toBe("not_yours");
    expect(world.settle(2, given, given.ownerEpoch, 2, "done")).toBe("settled");
  });

  test("the first failure of a thousand reaches the lead while the rest go on", () => {
    const { world, group } = start(1000);
    const first = group.tasks[0]!;
    world.settle(first.owner!, first, first.ownerEpoch, 1, "dropped");
    expect(world.news(group)?.reason).toBe("problems");
    world.markTold(group, world.news(group)!.items);
    expect(world.news(group)).toBeNull();
  });

  test("results reach the lead once, when the last is in", () => {
    const { world, group } = start(3);
    for (const [index, under] of group.tasks.entries()) {
      expect(world.news(group)).toBeNull();
      expect(world.settle(under.owner!, under, under.ownerEpoch, 1, "done")).toBe("settled");
      if (index < 2) expect(world.chatNews(lead).groups).toHaveLength(0);
    }
    expect(world.news(group)).toMatchObject({ reason: "rest", items: [{}, {}, {}] });
  });

  test("a lead can't finish past results it hasn't read", () => {
    const { world, top, group } = start(1);
    expect(world.settle(lead, top, top.ownerEpoch, 1, "done")).toBe("open_under");
    const under = group.tasks[0]!;
    world.settle(1, under, under.ownerEpoch, 1, "done");
    expect(world.settle(lead, top, top.ownerEpoch, 1, "done")).toBe("unread_results");
    expect(world.settle(lead, top, top.ownerEpoch, 1, "done")).toBe("settled");
  });

  test("a new owner of the parent hears of everything under it, told before or not", () => {
    const { world, top, group } = start(1);
    const under = group.tasks[0]!;
    world.settle(1, under, under.ownerEpoch, 1, "done");
    world.markTold(group, world.news(group)!.items);
    expect(world.chatNews(lead).groups).toEqual([]);
    world.give(top, 3);
    expect(world.chatNews(3).groups).toEqual([group]);
    expect(world.chatNews(lead).groups).toEqual([]);
  });

  test("a task with nothing new under it doesn't hide a free one it needs", () => {
    const { world, top } = start(0);
    const group = world.create(lead, top, [
      { owner: null, needs: [] },
      { owner: 1, needs: [0] },
    ]);
    const under = world.create(1, group.tasks[1]!, [{ owner: 2, needs: [] }]);
    const read = under.tasks[0]!;
    expect(world.settle(2, read, read.ownerEpoch, 1, "done")).toBe("settled");
    world.markTold(under, world.news(under)!.items);
    expect(world.news(group)).toMatchObject({ reason: "rest", items: [{ taskId: "1" }] });
  });

  test("a task that is moved is new to its asker, even at the same owner epoch", () => {
    const { world, group } = start(2);
    const [first, second] = group.tasks as [(typeof group.tasks)[0], (typeof group.tasks)[0]];
    const moved = world.create(1, first, [{ owner: null, needs: [] }]).tasks[0]!;
    world.markTold(moved.group, world.news(moved.group)!.items);
    expect(second.ownerEpoch).toBe(first.ownerEpoch);
    world.moveUnder(moved, second, 2);
    expect(world.news(moved.group)).toMatchObject({ reason: "rest" });
  });

  test("links that make a circle are refused, through both kinds", () => {
    const { world, top, group } = start(2);
    const [one, two] = group.tasks as [(typeof group.tasks)[0], (typeof group.tasks)[0]];
    expect(world.addNeed(one, two)).toBe(true);
    expect(world.addNeed(two, one)).toBe(false);
    expect(world.addNeed(one, top)).toBe(false);
  });

  test("dropping a task drops what is under it, but not what others still need", () => {
    const { world, top, group } = start(2);
    const [dropped, other] = group.tasks as [(typeof group.tasks)[0], (typeof group.tasks)[0]];
    const [plain, needed] = world.create(1, dropped, [
      { owner: 2, needs: [] },
      { owner: 3, needs: [] },
    ]).tasks as [(typeof group.tasks)[0], (typeof group.tasks)[0]];
    world.addNeed(other, needed);
    expect(world.settle(1, dropped, dropped.ownerEpoch, 1, "dropped")).toBe("settled");
    expect(plain.state).toBe("dropped");
    expect(needed.state).toBe("open");
    expect(needed.group.underTask).toBe(top);
  });
});

describe("chats working through random graphs", () => {
  const seeds = (count: number) => Array.from({ length: count }, (_, index) => index + 1);

  test("every task ends once, nothing goes untold, and wakes stay within the limit", () => {
    const refused = new Set<string>();
    for (const size of [40, 120]) {
      for (const seed of seeds(size === 40 ? 200 : 40)) {
        const { problems, counts } = playAgentTasks({ seed, tasks: size });
        expect({ size, seed, problems }).toEqual({ size, seed, problems: [] });
        for (const reason of Object.keys(counts.refused)) refused.add(reason);
      }
    }
    // The runs met every refusal, so the rules behind them were exercised.
    expect([...refused].sort()).toEqual([
      "already_settled",
      "circle",
      "not_yours",
      "text_changed",
      "unread_results",
    ]);
  }, 60_000);

  for (const fault of TASK_FAULTS) {
    test(`a planted mistake is caught: ${fault}`, () => {
      const caught = seeds(500).some(
        (seed) => playAgentTasks({ seed, tasks: 60, fault }).problems.length > 0,
      );
      expect(caught).toBe(true);
    }, 60_000);
  }
});
