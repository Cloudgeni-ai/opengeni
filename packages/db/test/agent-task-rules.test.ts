import { describe, expect, test } from "bun:test";
import {
  groupIsDue,
  NEWS_WAITS_AT_MOST_MS,
  responsibleAsker,
  standstill,
  type Asker,
  type TaskFacts,
} from "../src/agent-tasks/rules";
import { StandstillCheck } from "./fixtures/agent-task-check";
import { playAgentTasks } from "./fixtures/agent-task-play";
import { TASK_FAULTS, TaskWorld, type Chat, type Task } from "./fixtures/agent-task-world";

describe("when a task stands still", () => {
  const task = (facts: Partial<TaskFacts> = {}): TaskFacts => ({
    state: "open",
    waits: false,
    owner: { kind: "nobody" },
    ownerEpoch: 1,
    settledRevision: 0,
    readyRevision: 0,
    ...facts,
  });

  test("not while its owner goes on, it waits for others, or it is settled", () => {
    expect(standstill(task({ owner: { kind: "goes" } }))).toBeNull();
    expect(standstill(task({ waits: true }))).toBeNull();
    expect(standstill(task({ state: "done" }))).toBeNull();
  });

  test("each standstill has its own name", () => {
    const stopped = (event: string) => ({ owner: { kind: "stopped" as const, event } });
    const names = [
      task(),
      task(stopped("1")),
      task(stopped("2")),
      task({ owner: { kind: "gave_up", event: "1" } }),
      task({ ownerEpoch: 2 }),
      task({ settledRevision: 2 }),
      task({ readyRevision: 1 }),
    ].map(standstill);
    expect(new Set(names).size).toBe(names.length);
    expect(standstill(task(stopped("1")))).toBe(names[1]!);
  });
});

describe("who is responsible", () => {
  const asker = (facts: Partial<Asker> = {}): Asker => ({
    canGoOn: true,
    gaveUpOnIt: false,
    heard: "untold",
    ...facts,
  });

  test("the nearest that can go on and hasn't been told", () => {
    expect(responsibleAsker([asker(), asker()])).toEqual({ index: 0, tell: true });
    expect(responsibleAsker([asker({ canGoOn: false }), asker()])).toEqual({
      index: 1,
      tell: true,
    });
    expect(responsibleAsker([asker({ gaveUpOnIt: true }), asker()])?.index).toBe(1);
  });

  test("a chat that was told keeps it while its turn runs or it waits, and then it goes up", () => {
    expect(responsibleAsker([asker({ heard: "acting" }), asker()])).toEqual({
      index: 0,
      tell: false,
    });
    expect(responsibleAsker([asker({ heard: "passed" }), asker()])).toEqual({
      index: 1,
      tell: true,
    });
  });

  test("nobody when no chat is left", () => {
    expect(responsibleAsker([])).toBeNull();
    expect(responsibleAsker([asker({ heard: "passed" }), asker({ canGoOn: false })])).toBeNull();
  });
});

describe("when an asker hears of a group", () => {
  const group = {
    untoldResults: 0,
    untoldProblems: 0,
    problemsTold: 0,
    msSinceTold: 0,
    allSettled: false,
    atRest: false,
  };

  test("of results when the last task is settled", () => {
    expect(groupIsDue({ ...group, untoldResults: 9 })).toBe(false);
    expect(groupIsDue({ ...group, untoldResults: 9, allSettled: true })).toBe(true);
    expect(groupIsDue({ ...group, allSettled: true })).toBe(false);
  });

  test("of 1,000 problems in one go at the 1st, 2nd, 4th, 8th and so on", () => {
    const toldAt: number[] = [];
    let told = 0;
    for (let failed = 1; failed <= 1000; failed += 1) {
      if (!groupIsDue({ ...group, untoldProblems: failed - told, problemsTold: told })) continue;
      toldAt.push(failed);
      told = failed;
    }
    expect(toldAt).toEqual([1, 2, 4, 8, 16, 32, 64, 128, 256, 512]);
  });

  test("of a single problem after an hour at the latest", () => {
    const one = { ...group, untoldProblems: 1, problemsTold: 100 };
    expect(groupIsDue({ ...one, msSinceTold: NEWS_WAITS_AT_MOST_MS - 1 })).toBe(false);
    expect(groupIsDue({ ...one, msSinceTold: NEWS_WAITS_AT_MOST_MS })).toBe(true);
  });
});

describe("hard cases", () => {
  /** A world whose every step is also looked at from outside. */
  const start = (chatCount: number) => {
    const world = new TaskWorld(chatCount);
    const check = new StandstillCheck();
    const chats = world.chats as [Chat, Chat, Chat, Chat, Chat, Chat];
    const holds = () => {
      const seen = world.seen();
      check.observe(seen);
      expect(check.check(seen)).toEqual([]);
    };
    return {
      world,
      chats,
      holds,
      give: (from: Chat, above: Task | null, ...owners: Chat[]) => {
        const group = world.create(
          from,
          above,
          owners.map((owner) => ({ owner, needs: [] })),
        );
        for (const owner of owners) {
          world.begin(owner);
          world.end(owner, true);
        }
        return [...group.tasks] as [Task, Task, Task];
      },
      /** What the chat hears in a turn of its own. */
      turn: (chat: Chat, normally = true, waitsUntil: number | null = null) => {
        holds();
        const seen = world.seen();
        const { turn, groups } = world.begin(chat);
        const items = groups.flatMap((group) => group.items);
        const standing = items.filter((item) => item.stands).map((item) => item.task.id);
        expect(check.told(seen, chat.id, turn, standing)).toEqual([]);
        check.turnEnded(turn, !normally ? "cut off" : waitsUntil !== null ? "waited" : "done");
        world.end(chat, normally, waitsUntil);
        holds();
        return items.map((item) => item.task);
      },
      /** Told in a turn that ends with a question to a person. */
      ask: (chat: Chat) => {
        const seen = world.seen();
        const { turn, groups } = world.begin(chat);
        const tasks = groups.flatMap((group) => group.items.map((item) => item.task));
        expect(
          check.told(
            seen,
            chat.id,
            turn,
            tasks.map((task) => task.id),
          ),
        ).toEqual([]);
        check.turnEnded(turn, "waited");
        world.askPerson(chat);
        holds();
        return tasks;
      },
      hears: (chat: Chat) =>
        world.news(chat).groups.flatMap(({ items }) => items.map((item) => item.task)),
    };
  };

  test("a second stop by the same owner is told again", () => {
    const { world, chats, give, turn } = start(3);
    const [asker, owner] = chats;
    const [task] = give(asker, null, owner);
    world.stop(owner);
    expect(turn(asker)).toEqual([task]);
    world.comeBack(owner);
    world.stop(owner);
    expect(turn(asker)).toEqual([task]);
  });

  test("an asker that owns nothing and is cut off after it was told is told again", () => {
    const { world, chats, give, turn, hears } = start(3);
    const [asker, owner] = chats;
    const [task] = give(asker, null, owner);
    world.stop(owner);
    expect(turn(asker, false)).toEqual([task]);
    expect(turn(asker)).toEqual([task]);
    expect(hears(asker)).toEqual([]);
    expect(world.shown()).toEqual([task]);
  });

  test("a task under one that nobody owns goes to the next chat up", () => {
    const { world, chats, give, hears, holds } = start(4);
    const [lead, middle, worker] = chats;
    const [parent] = give(lead, null, middle);
    const [child] = give(middle, parent, worker);
    world.delete(middle);
    holds();
    expect(hears(lead)).toEqual([]);
    world.stop(worker);
    holds();
    expect(hears(lead)).toEqual([child]);
  });

  test("a chat that is told and does nothing passes it up, and a person sees the last", () => {
    const { world, chats, give, turn, hears } = start(4);
    const [lead, middle, worker] = chats;
    const [parent] = give(lead, null, middle);
    const [child] = give(middle, parent, worker);
    world.stop(worker);
    expect(turn(middle)).toEqual([child]);
    expect(turn(lead)).toEqual([child]);
    expect(world.shown()).toEqual([child]);
    expect([hears(middle), hears(lead)]).toEqual([[], []]);
  });

  test("a chat that chooses to wait keeps it, and is told again when the wait is over", () => {
    const { world, chats, give, turn, hears } = start(4);
    const [lead, middle, worker] = chats;
    const [parent] = give(lead, null, middle);
    const [child] = give(middle, parent, worker);
    world.stop(worker);
    turn(middle, true, 1000);
    expect([hears(middle), hears(lead)]).toEqual([[], []]);
    // Any turn ends the wait, and brings again what it waited with.
    expect(turn(middle)).toEqual([child]);
    expect(hears(lead)).toEqual([child]);
  });

  test("a chat that asks a person keeps it until the answer, and is then told again", () => {
    const { world, chats, give, turn, hears, holds, ask } = start(4);
    const [lead, middle, worker] = chats;
    const [parent] = give(lead, null, middle);
    const [child] = give(middle, parent, worker);
    world.stop(worker);
    expect(ask(middle)).toEqual([child]);
    // Other turns don't end that.
    expect(turn(middle)).toEqual([]);
    expect([hears(middle), hears(lead), world.shown()]).toEqual([[], [], []]);
    world.answer(middle);
    holds();
    expect(turn(middle)).toEqual([child]);
    expect(hears(lead)).toEqual([child]);
  });

  test("a wait for something else doesn't take a task back", () => {
    const { world, chats, give, turn, hears } = start(4);
    const [lead, middle, worker] = chats;
    const [parent] = give(lead, null, middle);
    const [child] = give(middle, parent, worker);
    world.stop(worker);
    expect(turn(middle)).toEqual([child]);
    turn(middle, true, 1000);
    expect(hears(lead)).toEqual([child]);
  });

  test("a result doesn't wait for a task that stands still", () => {
    const { world, chats, give, turn, hears, holds } = start(4);
    const [lead, one, two] = chats;
    const [stopped, other] = give(lead, null, one, two);
    world.stop(one);
    expect(turn(lead)).toEqual([stopped]);
    world.settle(two, other, world.assignment(other), "done");
    expect(hears(lead)).toEqual([]);
    world.now += NEWS_WAITS_AT_MOST_MS;
    holds();
    expect(turn(lead)).toEqual([other]);
  });

  test("nor for one further down or in another group that holds up the rest", () => {
    for (const where of ["under", "elsewhere"]) {
      const { world, chats, give, turn, hears, holds } = start(6);
      const [lead, one, two, worker, other] = chats;
      const [ended, held] = give(lead, null, one, two);
      const [stopped] = where === "under" ? give(two, held, worker) : give(other, null, worker);
      if (where === "elsewhere") world.addNeed(held, stopped);
      world.settle(one, ended, world.assignment(ended), "done");
      world.now += NEWS_WAITS_AT_MOST_MS;
      expect(hears(lead)).toEqual([]);
      world.stop(worker);
      holds();
      expect(turn(lead)).toEqual([ended]);
    }
  });

  test("a person isn't shown a result that a deleted chat had read", () => {
    const { world, chats, give, turn } = start(4);
    const [lead, one, two] = chats;
    const [read] = give(lead, null, one);
    const [unread] = give(lead, null, two);
    world.settle(one, read, world.assignment(read), "done");
    expect(turn(lead)).toEqual([read]);
    world.settle(two, unread, world.assignment(unread), "done");
    world.delete(lead);
    expect(world.shownResults()).toEqual([unread]);
  });

  test("a person sees the result while the chat that asked can't be told", () => {
    const { world, chats, give, turn } = start(3);
    const [lead, one] = chats;
    const [task] = give(lead, null, one);
    world.stop(lead);
    world.settle(one, task, world.assignment(task), "done");
    expect(world.shownResults()).toEqual([task]);
    world.comeBack(lead);
    expect(world.shownResults()).toEqual([]);
    expect(turn(lead)).toEqual([task]);
  });

  test("a new owner of the parent hears of everything under it, told before or not", () => {
    const { world, chats, give, turn, hears } = start(5);
    const [lead, middle, worker, next, other] = chats;
    const [parent] = give(lead, null, middle);
    const [stopped, dropped] = give(middle, parent, worker, other);
    world.settle(other, dropped, world.assignment(dropped), "dropped");
    world.stop(worker);
    expect(new Set(turn(middle))).toEqual(new Set([stopped, dropped]));
    world.give(parent, next);
    expect(new Set(turn(next))).toEqual(new Set([stopped, dropped]));
    expect(hears(middle)).toEqual([]);
  });

  test("an owner that stopped is no news while its task waits for others", () => {
    const { world, chats, give, hears, holds } = start(4);
    const [lead, middle, worker] = chats;
    const [parent] = give(lead, null, middle);
    const [child] = give(middle, parent, worker);
    world.stop(middle);
    expect(hears(lead)).toEqual([]);
    world.settle(worker, child, world.assignment(child), "done");
    holds();
    expect(hears(lead)).toEqual([parent]);
  });

  test("an answer from an earlier owner, for an old text or from before it was opened again", () => {
    const { world, chats, give } = start(4);
    const [asker, first, second] = chats;
    const [task] = give(asker, null, first);
    const old = world.assignment(task);
    world.changeText(task);
    expect(world.settle(first, task, old, "done")).toBe("changed");
    const now = world.assignment(task);
    expect(world.settle(first, task, now, "done")).toBe("settled");
    world.reopen(task);
    expect(world.settle(first, task, now, "done")).toBe("changed");
    world.give(task, second);
    expect(world.settle(first, task, world.assignment(task), "done")).toBe("not_yours");
  });

  test("results come once, with the last, and an owner can't finish past them", () => {
    const { world, chats, give, hears } = start(4);
    const [lead, one, two] = chats;
    const [top] = give(lead, null, lead);
    const [first, second] = give(lead, top, one, two);
    const finish = () => world.settle(lead, top, world.assignment(top), "done");
    expect(finish()).toBe("still_waits");
    world.settle(one, first, world.assignment(first), "done");
    expect(hears(lead)).toEqual([]);
    world.settle(two, second, world.assignment(second), "done");
    expect(hears(lead)).toEqual([first, second]);
    // The refusal hands them over, but only a running turn can be told.
    world.begin(lead);
    expect(hears(lead)).toEqual([]);
    expect(finish()).toBe("settled");
  });

  test("the first of a thousand failures is told while the rest go on", () => {
    const { world, chats, give, turn, hears } = start(3);
    const [lead, worker] = chats;
    const [first, second, third] = give(lead, null, ...Array.from({ length: 1000 }, () => worker));
    const drop = (task: Task) => world.settle(worker, task, world.assignment(task), "dropped");
    drop(first);
    expect(turn(lead)).toEqual([first]);
    drop(second);
    expect(turn(lead)).toEqual([second]);
    drop(third);
    expect(hears(lead)).toEqual([]);
    world.now += NEWS_WAITS_AT_MOST_MS;
    expect(hears(lead)).toEqual([third]);
  });

  test("a chat isn't told what it did itself", () => {
    const { world, chats, give } = start(2);
    const [lead, one] = chats;
    const [top] = give(lead, null, one);
    world.stop(one);
    world.begin(lead);
    world.read(lead, top);
    expect(world.give(top, lead, lead)).toBe(true);
    expect(world.news(lead)).toEqual({ tasks: [], groups: [] });
    world.settle(lead, top, world.assignment(top), "done");
    expect(world.news(lead)).toEqual({ tasks: [], groups: [] });
  });

  test("nobody hands on, changes or opens again what they haven't read", () => {
    const { world, chats, give } = start(4);
    const [lead, one, two] = chats;
    const [task] = give(lead, null, one);
    world.begin(lead);
    world.read(lead, task);
    world.changeText(task);
    expect(world.give(task, two, lead)).toBe(false);
    expect(world.changeText(task, lead)).toBe(false);
    world.read(lead, task);
    expect(world.changeText(task, lead)).toBe(true);
    expect(world.give(task, two, lead)).toBe(true);
    // What was said when it was opened again counts too, but not that it was settled.
    world.settle(two, task, world.assignment(task), "done");
    expect(world.reopen(task, lead)).toBe(true);
    world.settle(two, task, world.assignment(task), "done");
    world.reopen(task);
    expect(world.give(task, one, lead)).toBe(false);
  });

  test("an owner's own change doesn't hide that its task was opened again", () => {
    const { world, chats, give } = start(3);
    const [lead, other] = chats;
    const [top] = give(lead, null, lead);
    const [part] = give(lead, top, other);
    world.begin(lead);
    world.read(lead, part);
    world.give(part, lead, lead);
    world.addNeed(part, give(lead, top, other)[0]);
    const need = [...part.needs][0]!;
    world.settle(other, need, world.assignment(need), "done");
    // Its need ended while the turn ran, and it changes the text without knowing.
    expect(world.changeText(part, lead)).toBe(true);
    expect(world.news(lead).tasks).toEqual([part]);
    // The text is its own now, so it may go on with it.
    expect(world.changeText(part, lead)).toBe(true);
    expect(world.give(part, lead, lead)).toBe(true);
    expect(world.news(lead).tasks).toEqual([part]);
  });

  test("links that make a circle are refused, through both kinds", () => {
    const { world, chats, give } = start(3);
    const [lead, one, two] = chats;
    const [top] = give(lead, null, lead);
    const [first, second] = give(lead, top, one, two);
    expect(world.addNeed(first, second)).toBe(true);
    expect(world.addNeed(second, first)).toBe(false);
    expect(world.addNeed(first, top)).toBe(false);
  });

  test("a task whose need is opened again waits, and its owner is told when it can go on", () => {
    const { world, chats, give } = start(3);
    const [lead, one, two] = chats;
    const [first, second] = give(lead, null, one, two);
    world.addNeed(second, first);
    world.settle(one, first, world.assignment(first), "done");
    world.begin(two);
    const before = world.assignment(second);
    world.reopen(first);
    expect(world.settle(two, second, before, "done")).toBe("still_waits");
    world.settle(one, first, world.assignment(first), "done");
    expect(world.settle(two, second, before, "done")).toBe("changed");
    expect(world.news(two).tasks).toEqual([second]);
  });

  test("deleting chats drops what only they had, and keeps what a living chat has", () => {
    const { world, chats, give } = start(4);
    const [lead, one, two] = chats;
    const [mine, theirs] = give(lead, null, lead, one);
    const [under] = give(lead, mine, two);
    world.delete(lead);
    expect([mine, under, theirs].map((task) => task.state)).toEqual(["dropped", "dropped", "open"]);
    world.delete(one);
    expect(theirs.state).toBe("dropped");
    expect(world.shown()).toEqual([]);
  });

  test("a deletion leaves alone what others asked for, and what already waited for a person", () => {
    const { world, chats, give, holds } = start(5);
    const [lead, one, two, unrelated] = chats;
    const [handedBack] = give(lead, null, one);
    const own = [...world.create(null, null, [{ owner: two, needs: [] }]).tasks][0]!;
    world.delete(lead);
    world.give(handedBack, null);
    world.delete(unrelated);
    world.delete(two);
    holds();
    expect([handedBack, own].map((task) => task.state)).toEqual(["open", "open"]);
    expect(world.shown()).toEqual([handedBack, own]);
  });

  test("dropping a task keeps what others need, and what that needs in turn", () => {
    const { world, chats, give } = start(6);
    const [lead, one, two, three, four] = chats;
    const [top] = give(lead, null, lead);
    const [dropped, other] = give(lead, top, one, two);
    const [first, needed, plain] = give(one, dropped, three, four, four);
    world.addNeed(needed, first);
    world.addNeed(other, needed);
    world.settle(one, dropped, world.assignment(dropped), "dropped");
    expect([first, needed, plain].map((task) => task.state)).toEqual(["open", "open", "dropped"]);
    expect([first, needed].map((task) => task.group.above)).toEqual([top, top]);
  });
});

describe("chats working through random graphs", () => {
  const seeds = (count: number) => Array.from({ length: count }, (_, index) => index + 1);

  test("every standstill has exactly one chat, or a person, until every task has ended", () => {
    const refused = new Set<string>();
    let standstills = 0;
    for (const [tasks, count] of [
      [40, 80],
      [120, 3],
    ] as const) {
      for (const seed of seeds(count)) {
        const { problems, counts } = playAgentTasks({ seed, tasks });
        expect({ tasks, seed, problems }).toEqual({ tasks, seed, problems: [] });
        standstills += counts.standstills;
        for (const reason of Object.keys(counts.refused)) refused.add(reason);
      }
    }
    // The runs met the rules they are here to test.
    expect(standstills).toBeGreaterThan(500);
    expect([...refused].sort()).toEqual([
      "already_settled",
      "changed",
      "circle",
      "not_yours",
      "still_waits",
      "unread",
      "unread_results",
    ]);
  }, 120_000);

  for (const fault of TASK_FAULTS) {
    test(`a planted mistake is caught: ${fault}`, () => {
      const caught = seeds(200).some(
        (seed) => playAgentTasks({ seed, tasks: 40, fault }).problems.length > 0,
      );
      expect(caught).toBe(true);
    }, 120_000);
  }
});
