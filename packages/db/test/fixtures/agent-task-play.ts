// Plays chats that work through a random graph of agent tasks, without models.
// They split work, finish it, hand it on or back, stop, come back, are deleted,
// ask a person or wait for something outside, are cut off right after they were
// told something, are told something and do nothing, answer twice or too late,
// and change what is wanted or open it again while others work. A person does the
// last two as well, and asks for tasks of their own. Everything follows from the seed.
//
// After every step StandstillCheck looks at it from outside. What each chat has
// been told, and whether it had to be told then, is counted here as well, never
// by the rules under test.
import { type Seen, StandstillCheck } from "./agent-task-check";
import { TaskWorld, type Chat, type Group, type Task, type TaskFault } from "./agent-task-world";

export type PlayInput = {
  seed: number;
  tasks: number;
  fault?: TaskFault | null;
  /** Another world to play in, such as one that writes down every step. */
  world?: (chats: number) => TaskWorld;
};

export type PlayCounts = {
  tasks: number;
  groups: number;
  standstills: number;
  /** Turns started by news of tasks. */
  wakes: number;
  /** What those turns were told: tasks given, groups finished, times problems were told. */
  given: number;
  finished: number;
  problemsTold: number;
  /** Times results were told of a group whose other tasks stand still. */
  atRest: number;
  /** Turns started so that an owner goes on with a task. */
  continued: number;
  /** Standing tasks a person had to move because no chat was left. */
  byPerson: number;
  refused: Record<string, number>;
};

export type PlayResult = { problems: string[]; counts: PlayCounts };

const HOUR = 60 * 60_000;
/** A step is 20 seconds, so an hour is 180 of them. */
const STEP = 20_000;

function random(seed: number) {
  let state = (seed * 2654435761) >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  return {
    chance: (share: number) => next() < share,
    below: (count: number) => Math.floor(next() * count),
    pick: <Item>(items: readonly Item[]): Item | undefined =>
      items[Math.floor(next() * items.length)],
  };
}

type Turn = {
  steps: number;
  /** News it still has to act on: a standing task, or a settled one. */
  todo: Task[];
  waitsUntil: number | null;
  /** It ends with a question to a person. */
  asks: boolean;
  /** It has a task it could work on and does nothing. */
  lazy: boolean;
  /** What it was told in this turn, to take back if it is cut off. */
  heard: string[];
  pace: Map<string, { problems: number; last: number }>;
};

export function playAgentTasks(input: PlayInput): PlayResult {
  const rng = random(input.seed);
  const chatCount = Math.max(6, Math.ceil(input.tasks / 12));
  const world = input.world?.(chatCount) ?? new TaskWorld(chatCount, input.fault ?? null);
  const check = new StandstillCheck();
  const problems = new Set<string>();
  const refused: Record<string, number> = {};
  const counts = { wakes: 0, given: 0, finished: 0, problemsTold: 0, atRest: 0, continued: 0, byPerson: 0 };
  const turns = new Map<Chat, Turn>();
  const split = new Set<Task>();
  const reopened = new Map<Task, number>();
  /** What an owner knew of each of its tasks when it last heard of it. */
  const known = new Map<Task, { chat: Chat; name: string }>();
  /** Everything told in a turn that wasn't cut off, by asker. */
  const heard = new Set<string>();
  const pace = new Map<string, { problems: number; last: number }>();
  const heldSince = new Map<Group, number>();
  const late: { chat: Chat; task: Task; name: string }[] = [];

  const living = () => world.chats.filter((chat) => chat.now === "goes");
  const alive = () => world.chats.filter((chat) => chat.now !== "deleted");
  const readKey = (chat: Chat, task: Task) =>
    `${chat.id} read #${task.id}: text ${task.textRevision}, opened ${Math.floor(task.settledRevision / 2)}`;
  /** Read in a turn that isn't cut off later. Reading twice is fine. */
  const note = (chat: Chat, what: string) => {
    if (chat.turn === null || heard.has(what)) return;
    heard.add(what);
    turns.get(chat)?.heard.push(what);
  };
  const reads = (chat: Chat, task: Task) => {
    world.read(chat, task);
    note(chat, readKey(chat, task));
    note(chat, `${readKey(chat, task)}, needs ${task.needsRevision}`);
  };
  /**
   * A chat changes a task itself, now and then without having read it as it is.
   * It may only do so if it had, and then knows the rest of it as before.
   */
  const changes = (chat: Chat, task: Task, change: () => boolean): boolean => {
    if (rng.chance(0.8)) reads(chat, task);
    const words = heard.has(readKey(chat, task));
    const all = heard.has(`${readKey(chat, task)}, needs ${task.needsRevision}`);
    if (!change()) {
      if (!words) refused.unread = (refused.unread ?? 0) + 1;
      return false;
    }
    if (!words) problems.add(`#${task.id} was changed by a chat that hadn't read it as it was`);
    note(chat, readKey(chat, task));
    if (all) note(chat, `${readKey(chat, task)}, needs ${task.needsRevision}`);
    if (task.owner === chat && all) learn(chat, task);
    else if (world.workable(chat).includes(task) && !world.news(chat).tasks.includes(task)) {
      problems.add(`#${task.id}: its owner changed it and isn't told what it doesn't know of it`);
    }
    return true;
  };
  const place = (group: Group) =>
    group.above ? `#${group.above.id}/${group.above.ownerEpoch}` : `group ${group.id}`;
  const resultRead = (chat: Chat, task: Task) =>
    `${chat.id} at ${place(task.group)}: #${task.id} settled ${task.settledRevision}`;

  const learn = (chat: Chat, task: Task) => {
    known.set(task, { chat, name: world.assignment(task) });
  };

  const create = (chat: Chat | null, above: Task | null, count: number) => {
    const group = world.create(
      chat,
      above,
      Array.from({ length: count }, (_, index) => {
        const needs = new Set<number>();
        for (let link = 0; link < 2; link += 1) {
          if (index > 0 && rng.chance(0.25)) needs.add(rng.below(index));
        }
        return { owner: rng.pick(alive())!, needs: [...needs] };
      }),
    );
    if (!chat) return;
    for (const task of group.tasks) {
      note(chat, readKey(chat, task));
      note(chat, `${readKey(chat, task)}, needs ${task.needsRevision}`);
      if (task.owner === chat) learn(chat, task);
    }
  };

  const topOf = (task: Task): Task => (task.group.above ? topOf(task.group.above) : task);

  /** Drops along with a task what is under it, but never what an open task still needs. */
  const dropping = (dropped: Task | null, change: () => void) => {
    const open = world.tasks.filter((task) => task.state === "open" && task !== dropped);
    change();
    for (const task of open) {
      if (task.state === "open") continue;
      const waiting = [...task.neededBy].find((other) => other.state === "open");
      if (waiting) problems.add(`#${task.id} was dropped along, but #${waiting.id} needs it`);
    }
  };

  /** An asker that settles a task itself knows the result. */
  const did = (chat: Chat, task: Task) => {
    if (chat.turn !== null && world.asker(task.group) === chat) hear(chat, resultRead(chat, task));
  };

  const settle = (chat: Chat, task: Task, name: string, state: "done" | "dropped") => {
    const allowed =
      task.owner === chat && world.assignment(task) === name && task.state === "open";
    const unread = world
      .groupsUnder(task)
      .flatMap((group) => [...group.tasks].filter((under) => under.state !== "open"))
      .filter((under) => !heard.has(resultRead(chat, under)));
    const kept = [...task.under, ...task.needs].filter((other) => other.state === "open");
    let answer!: ReturnType<typeof world.settle>;
    dropping(task, () => {
      answer = world.settle(chat, task, name, state);
    });
    if (answer === "unread_results") {
      for (const under of unread) hear(chat, resultRead(chat, under));
    }
    if (answer !== "settled") {
      refused[answer] = (refused[answer] ?? 0) + 1;
      return answer;
    }
    if (!allowed) {
      problems.add(`#${task.id} was settled by a chat that didn't have it, or didn't know its state`);
    }
    did(chat, task);
    if (state === "done") {
      for (const under of unread) {
        problems.add(`#${task.id} was finished before its owner read the result of #${under.id}`);
      }
      for (const under of kept) problems.add(`#${task.id} was finished with #${under.id} open`);
    }
    return answer;
  };

  const hear = (chat: Chat, what: string) => {
    if (heard.has(what)) problems.add(`told twice: ${what}`);
    heard.add(what);
    turns.get(chat)?.heard.push(what);
  };

  /** By the checker's own word: nothing its open tasks wait for, near or far, can go on. */
  const rests = (seen: Seen, group: Group) => {
    const left = new Set<number>();
    const visit = (id: number): boolean => {
      const task = seen.tasks.get(id)!;
      if (!task.open || left.has(id)) return true;
      left.add(id);
      const open = task.waitsFor.filter((other) => seen.tasks.get(other)!.open);
      return open.length > 0 ? open.every(visit) : check.standstill(seen, task) !== null;
    };
    return [...group.tasks].every((task) => visit(task.id)) && left.size > 0;
  };

  /** Results somebody ought to know of by now. */
  const checkResults = (seen: Seen) => {
    const shown = new Set(world.shownResults());
    for (const { id, group } of shown) {
      const chat = group.askedBy;
      if (chat && heard.has(resultRead(chat, world.tasks[id]!))) {
        problems.add(`the result of #${id} is shown, but the chat that asked had read it`);
      }
    }
    for (const group of world.groups) {
      if (group.above && group.above.state !== "open") continue;
      const asker = group.above ? group.above.owner : group.askedBy;
      const untold = [...group.tasks].filter(
        (task) => task.state !== "open" && (!asker || !heard.has(resultRead(asker, task))),
      );
      if (!asker || asker.now !== "goes") {
        const lost = group.above ? undefined : untold.find((task) => !shown.has(task));
        if (lost) problems.add(`nobody can be told the result of #${lost.id}, or sees it`);
        heldSince.delete(group);
        continue;
      }
      if (untold.length === 0 || !rests(seen, group)) {
        heldSince.delete(group);
        continue;
      }
      const since = heldSince.get(group) ?? world.now;
      heldSince.set(group, since);
      if (world.now - since <= HOUR) continue;
      const offered = world.news(asker).groups.some((news) => news.group === group);
      if (!offered) problems.add(`the result of #${untold[0]!.id} waits for what stands still`);
    }
  };

  const begin = (chat: Chat) => {
    const seen = world.seen();
    const ownWork = world.workable(chat).length > 0;
    const { turn, tasks, groups } = world.begin(chat);
    const now: Turn = {
      steps: 1 + rng.below(4),
      todo: [],
      waitsUntil: null,
      asks: false,
      lazy: rng.chance(0.06),
      heard: [],
      pace: new Map(),
    };
    turns.set(chat, now);
    if (tasks.length + groups.length > 0) counts.wakes += 1;
    else if (ownWork) counts.continued += 1;
    counts.given += tasks.length;
    for (const task of tasks) {
      const name = world.assignment(task);
      hear(chat, `${chat.id}: assignment ${name} of #${task.id}`);
      note(chat, readKey(chat, task));
      note(chat, `${readKey(chat, task)}, needs ${task.needsRevision}`);
      learn(chat, task);
    }
    for (const { group, items } of groups) {
      const standing = items.filter((item) => item.stands).map((item) => item.task);
      for (const problem of check.told(seen, chat.id, turn, standing.map((task) => task.id))) {
        problems.add(problem);
      }
      const settled = items.filter((item) => !item.stands).map((item) => item.task);
      for (const task of settled) hear(chat, resultRead(chat, task));
      now.todo.push(...items.map((item) => item.task));
      // Was it due, by this program's own count?
      const key = `${chat.id} at ${place(group)}, group ${group.id}`;
      const before = pace.get(key) ?? { problems: 0, last: -Infinity };
      const bad = standing.length + settled.filter((task) => task.state === "dropped").length;
      const finished = [...group.tasks].every((task) => task.state !== "open");
      const due = bad > 0 && (bad >= before.problems || world.now - before.last >= HOUR);
      if (finished) counts.finished += 1;
      else if (due) counts.problemsTold += 1;
      const rested =
        settled.length > 0 && rests(seen, group) && world.now - before.last >= HOUR;
      if (!finished && !due && rested) counts.atRest += 1;
      if (!finished && !due && !rested) problems.add(`${key} was told too early`);
      if (items.length === 0) problems.add(`${key} was woken for nothing`);
      now.pace.set(key, before);
      pace.set(key, { problems: before.problems + bad, last: world.now });
    }
  };

  const end = (chat: Chat, normally: boolean) => {
    const turn = turns.get(chat);
    if (!turn) return;
    turns.delete(chat);
    check.turnEnded(chat.turn!, 
      !normally ? "cut off" : turn.asks || turn.waitsUntil !== null ? "waited" : "done",
    );
    if (normally) return;
    for (const what of turn.heard) heard.delete(what);
    for (const [key, before] of turn.pace) pace.set(key, before);
  };

  const act = (chat: Chat, turn: Turn, task: Task) => {
    if (task.state === "open") {
      if (!world.standstill(task)) return;
      const roll = rng.below(100);
      if (roll < 65) {
        changes(chat, task, () => world.give(task, rng.pick(living()) ?? chat, chat));
      } else if (roll < 75) changes(chat, task, () => world.give(task, chat, chat));
      else if (roll < 80) {
        let dropped = false;
        dropping(task, () => {
          dropped = world.drop(task, chat);
        });
        if (dropped) did(chat, task);
      } else if (roll < 86) turn.waitsUntil = world.now + STEP * (1 + rng.below(400));
      else if (roll < 92) turn.asks = true;
      // Otherwise it does nothing, and the next chat up is responsible.
    } else if ((reopened.get(task) ?? 0) < 2 && rng.chance(0.1) && changes(chat, task, () => world.reopen(task, chat))) {
      reopened.set(task, (reopened.get(task) ?? 0) + 1);
      // An old "done" may still be on its way.
      const last = known.get(task);
      if (last && rng.chance(0.5) && last.chat.now === "goes") {
        settle(last.chat, task, last.name, "done");
      }
    }
  };

  const work = (chat: Chat) => {
    if (rng.chance(0.03)) {
      // It drops something of its own, whatever is still open under it.
      const mine = rng.pick(
        world.tasks.filter((task) => task.owner === chat && task.under.size > 0),
      );
      const last = mine && known.get(mine);
      if (mine && last?.chat === chat) {
        settle(chat, mine, last.name, "dropped");
        return;
      }
    }
    if (rng.chance(0.08)) {
      // It says something else about what it asked for, half the time of what it owns itself.
      const own = rng.chance(0.5);
      const asked = rng.pick(
        world.tasks.filter(
          (task) =>
            task.state === "open" &&
            world.asker(task.group) === chat &&
            (!own || task.owner === chat),
        ),
      );
      if (asked) changes(chat, asked, () => world.changeText(asked, chat));
    }
    const task = rng.pick(
      world.workable(chat).filter((mine) => known.get(mine)?.chat === chat),
    );
    if (!task) return;
    if (rng.chance(0.03)) {
      // It says done although the task still waits for others.
      const waiting = rng.pick(
        world.tasks.filter((mine) => known.get(mine)?.chat === chat && world.waits(mine)),
      );
      if (waiting) settle(chat, waiting, known.get(waiting)!.name, "done");
    }
    const { name } = known.get(task)!;
    const room = input.tasks - world.tasks.length;
    if (!split.has(task) && room > 0 && rng.chance(world.tasks.length < 30 ? 0.9 : 0.35)) {
      split.add(task);
      const count = rng.chance(0.1)
        ? 1 + rng.below(Math.ceil(input.tasks / 3))
        : 1 + rng.below(12);
      create(chat, task, Math.min(room, count));
      return;
    }
    if (rng.chance(0.08)) {
      const other = rng.pick(world.tasks)!;
      if (other !== task && other.state === "open") {
        if (world.addNeed(task, other)) return;
        refused.circle = (refused.circle ?? 0) + 1;
      }
    }
    if (rng.chance(0.04)) {
      const to = rng.chance(0.5) ? null : (rng.pick(living()) ?? null);
      if (changes(chat, task, () => world.give(task, to, chat))) late.push({ chat, task, name });
      return;
    }
    // The text may change between what the chat last read and its answer.
    if (rng.chance(0.03)) world.changeText(task);
    const state = rng.chance(0.06) ? "dropped" : "done";
    settle(chat, task, name, state);
    if (rng.chance(0.15) && task.owner === chat) settle(chat, task, name, state);
  };

  const step = (chat: Chat, turn: Turn) => {
    // Cut off soon after it was told something. Only then: it hears it all again, so a
    // chat with a thousand things to look at would never get through them.
    if (turn.todo.length > 0 && turn.steps > 0 && rng.chance(0.04) && world.now < quietAfter) {
      end(chat, false);
      world.end(chat, false);
      return;
    }
    const task = turn.todo.shift();
    if (task) act(chat, turn, task);
    else if (!turn.lazy) work(chat);
    turn.steps -= 1;
    if (turn.steps > 0 || turn.todo.length > 0) return;
    // It may wait for a build, whatever it was told.
    if (rng.chance(0.05)) turn.waitsUntil ??= world.now + STEP * (1 + rng.below(1000));
    const waits = turn.asks || turn.waitsUntil !== null;
    const gaveUp = turn.lazy && !waits && world.workable(chat).length > 0;
    end(chat, true);
    if (gaveUp) world.giveUp(chat);
    else if (turn.asks) world.askPerson(chat);
    else world.end(chat, true, turn.waitsUntil);
  };

  const disturb = () => {
    const chat = rng.pick(world.chats)!;
    if (rng.chance(0.03) && chat.now === "goes") {
      for (const task of world.tasks) {
        const last = known.get(task);
        if (task.owner === chat && last?.chat === chat) late.push({ chat, task, name: last.name });
      }
      end(chat, false);
      world.stop(chat);
    } else if (rng.chance(0.02) && chat.now === "goes" && chat.turn !== null) {
      turns.get(chat)!.asks = true;
      end(chat, true);
      world.askPerson(chat);
    } else if (rng.chance(0.004) && alive().length > 3) {
      end(chat, false);
      const before = world.tasks
        .filter((task) => task.state === "open")
        .map((task) => ({ task, top: topOf(task), owner: topOf(task).owner }));
      dropping(null, () => world.delete(chat));
      for (const { task, top, owner } of before) {
        if (task.state === "open") continue;
        const asked = top.group.askedBy;
        if (asked === chat || (asked?.now === "deleted" && owner === chat)) continue;
        problems.add(`#${task.id} was dropped with chat ${chat.id}, which had no part in it`);
      }
    }
    if (rng.chance(0.03)) world.changeText(rng.pick(world.tasks)!);
    if (rng.chance(0.01)) {
      const task = rng.pick(world.tasks)!;
      if ((reopened.get(task) ?? 0) < 2 && world.reopen(task)) {
        reopened.set(task, (reopened.get(task) ?? 0) + 1);
      }
    }
  };

  const recover = () => {
    for (const chat of world.chats) {
      if (chat.now === "stopped" && rng.chance(0.015)) world.comeBack(chat);
      const idle = chat.now === "goes" && chat.turn === null;
      if (idle && chat.asked !== null && rng.chance(0.015)) {
        world.answer(chat);
        begin(chat);
      }
      // What it waited for has come, or its time is up: a turn starts.
      if (chat.now === "goes" && chat.turn === null && (chat.wait?.until ?? Infinity) <= world.now) {
        begin(chat);
      }
    }
    if (late.length > 0 && rng.chance(0.1)) {
      const [answer] = late.splice(rng.below(late.length), 1);
      // It says done after the task went to somebody else.
      if (answer!.chat.now === "goes" && known.get(answer!.task)?.name !== answer!.name) {
        settle(answer!.chat, answer!.task, answer!.name, "done");
      }
    }
    // Only a person can move what no chat is left for.
    const shown = rng.pick(world.shown());
    if (shown && rng.chance(0.01)) {
      const chat = rng.pick(living());
      if (chat) {
        world.give(shown, chat);
        counts.byPerson += 1;
      }
    }
  };

  // One task its asker owns itself, and a few asked by chats that own nothing.
  create(world.chats[0]!, null, 1);
  // A person asks for some without a chat.
  for (let index = rng.below(4); index > 0; index -= 1) {
    create(rng.chance(0.3) ? null : rng.pick(world.chats)!, null, 1 + rng.below(4));
  }

  const quietAfter = STEP * input.tasks * 25;
  const limit = STEP * (input.tasks * 400 + 6000);
  const done = () =>
    turns.size === 0 &&
    world.tasks.every((task) => task.state !== "open") &&
    world.chats.every((chat) => chat.now === "goes" || chat.now === "deleted") &&
    world.chats.every((chat) => {
      const news = world.news(chat);
      return news.tasks.length + news.groups.length === 0;
    });
  for (; world.now < limit && problems.size === 0; world.now += STEP) {
    if (world.now < quietAfter) disturb();
    recover();
    const running = rng.pick([...turns.keys()]);
    if (running && rng.chance(0.75)) {
      step(running, turns.get(running)!);
    } else {
      const next = rng.pick(
        living().filter((chat) => {
          if (chat.turn !== null) return false;
          const news = world.news(chat);
          if (news.tasks.length + news.groups.length > 0) return true;
          // The engine continues a chat that has work, unless it gave up or waits.
          return !chat.hasGivenUp && !world.isWaiting(chat) && world.workable(chat).length > 0;
        }),
      );
      if (next) begin(next);
      else if (done()) break;
    }
    const seen = world.seen();
    check.observe(seen);
    for (const problem of check.check(seen)) problems.add(problem);
    checkResults(seen);
  }

  const open = world.tasks.filter((task) => task.state === "open").length;
  if (problems.size === 0 && open > 0) problems.add(`${open} of ${world.tasks.length} never ended`);
  for (const group of world.groups) {
    const asker = world.asker(group);
    if (problems.size > 0 || !asker || group.above) continue;
    for (const task of group.tasks) {
      if (!heard.has(resultRead(asker, task))) problems.add(`nobody read the result of #${task.id}`);
    }
  }
  const reasons = counts.given + counts.finished + counts.problemsTold + counts.atRest;
  if (counts.wakes > reasons) problems.add(`${counts.wakes} wakes for ${reasons} reasons`);
  return {
    problems: [...problems],
    counts: {
      tasks: world.tasks.length,
      groups: world.groups.length,
      standstills: check.stands.size,
      ...counts,
      refused,
    },
  };
}
