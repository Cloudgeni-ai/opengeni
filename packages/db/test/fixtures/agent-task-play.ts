// Plays chats that work through a random graph of agent tasks, without models:
// they split work, take it, finish it, stop, come back, wait for a person,
// answer twice or too late, and change what is wanted while others work.
// Everything follows from the seed, so a failing run can be repeated.
import { TaskWorld, type Group, type Task, type TaskFault } from "./agent-task-world";

export type PlayInput = { seed: number; tasks: number; fault?: TaskFault | null };

export type PlayCounts = {
  tasks: number;
  groups: number;
  /** Times a task was given to a chat. */
  given: number;
  /** Stops, returns, waits for a person, changes and tasks opened again. */
  happened: number;
  /** Messages about problems sent before their group had come to rest. */
  early: number;
  wakes: number;
  refused: Record<string, number>;
};

export type PlayResult = { problems: string[]; counts: PlayCounts };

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
  /** Groups whose news this turn was given, until it has acted on them. */
  groups: Group[];
  /** The owner epoch and text of each task as this chat last read them. */
  seen: Map<Task, { epoch: number; text: number }>;
};

export function playAgentTasks(input: PlayInput): PlayResult {
  const rng = random(input.seed);
  const chatCount = Math.max(6, Math.ceil(input.tasks / 12));
  const world = new TaskWorld(chatCount, input.fault ?? null);
  const problems: string[] = [];
  const refused: Record<string, number> = {};
  let given = 0;
  let happened = 0;
  let early = 0;
  let wakes = 0;
  const turns = new Map<number, Turn>();
  const gone = new Set<number>();
  const split = new Set<Task>();
  const reopened = new Map<Task, number>();
  /** Per group and asker, since a new asker hears everything again. */
  const earlyByGroup = new Map<string, { messages: number; problems: number }>();
  /**
   * Which results each owner has been given, by the player's own count, so that
   * a mistake in the rules can't hide itself.
   */
  const resultsRead = new Set<string>();
  const volunteers: { chat: number; parent: Task }[] = [];
  const late: { chat: number; task: Task; epoch: number; text: number }[] = [];

  const goes = (chat: number) => world.chats[chat]!.can === "goes";
  const goingChat = () => rng.pick(world.chats.filter((chat) => chat.can === "goes"))?.id ?? null;
  const see = (turn: Turn, task: Task) => {
    world.tellOwner(task);
    turn.seen.set(task, { epoch: task.ownerEpoch, text: task.textRevision });
  };
  const reading = (parent: Task, under: Task) =>
    `${parent.id}/${parent.ownerEpoch}/${under.id}/${under.settledRevision}`;
  const read = (parent: Task | null, items: { taskId: string }[]) => {
    if (!parent) return;
    for (const item of items) resultsRead.add(reading(parent, world.tasks[Number(item.taskId)]!));
  };
  const give = (task: Task, chat: number) => {
    world.give(task, chat);
    given += 1;
    happened += 1;
  };

  const create = (chat: number, parent: Task | null, count: number) => {
    const free = count >= 4 && rng.chance(0.4);
    const items = Array.from({ length: count }, (_, index) => {
      const needs = new Set<number>();
      for (let link = 0; link < 2; link += 1) {
        if (index > 0 && rng.chance(0.25)) needs.add(rng.below(index));
      }
      const owner = free ? null : rng.chance(0.9) ? rng.below(chatCount) : null;
      if (owner !== null) given += 1;
      return { owner, needs: [...needs] };
    });
    const group = world.create(chat, parent, items);
    if (free && parent) {
      for (let index = 0; index < 1 + rng.below(3); index += 1) {
        volunteers.push({ chat: rng.below(chatCount), parent });
      }
    }
    return group;
  };

  const settle = (
    chat: number,
    task: Task,
    seen: { epoch: number; text: number },
    state: "done" | "dropped",
  ) => {
    const allowed =
      task.owner === chat && task.ownerEpoch === seen.epoch && task.textRevision === seen.text;
    const unread = world.groupsUnder(task).flatMap((group) => world.untold(group));
    const answer = world.settle(chat, task, seen.epoch, seen.text, state);
    if (answer === "unread_results") read(task, unread);
    if (answer === "settled" && state === "done") {
      for (const under of task.under) {
        if (resultsRead.has(reading(task, under))) continue;
        problems.push(`#${task.id} was finished before its owner read the result of #${under.id}`);
      }
    }
    if (answer !== "settled") {
      refused[answer] = (refused[answer] ?? 0) + 1;
    } else if (!allowed) {
      problems.push(`#${task.id} was settled by a chat that no longer had it, or for an old text`);
    }
    return answer;
  };

  const actOnNews = (chat: number, group: Group) => {
    for (const task of [...group.tasks]) {
      const facts = world.facts(task);
      if (task.state === "open") {
        if (facts.waitsForNeed) continue;
        if (facts.owner === "stopped" || (facts.owner === null && !facts.waitsForUnder)) {
          give(task, goingChat() ?? chat);
        }
      } else if ((reopened.get(task) ?? 0) < 2 && rng.chance(0.1) && world.reopen(task)) {
        reopened.set(task, (reopened.get(task) ?? 0) + 1);
        happened += 1;
      }
    }
  };

  const work = (chat: number, turn: Turn) => {
    // Between two steps a running chat is told what changed in its own tasks.
    for (const task of world.tasks) {
      if (task.owner === chat && task.state === "open" && turn.seen.has(task)) see(turn, task);
    }
    const task = rng.pick(world.workable(chat));
    if (!task) return;
    if (!turn.seen.has(task)) see(turn, task);
    const seen = turn.seen.get(task)!;
    const room = input.tasks - world.tasks.length;
    if (!split.has(task) && room > 0 && rng.chance(world.tasks.length < 30 ? 0.9 : 0.35)) {
      split.add(task);
      const count = rng.chance(0.1)
        ? 1 + rng.below(Math.ceil(input.tasks / 3))
        : 1 + rng.below(12);
      create(chat, task, Math.min(room, count));
      return;
    }
    if (rng.chance(0.05)) {
      const other = rng.pick(world.tasks)!;
      if (other !== task && other.state === "open") {
        if (world.addNeed(task, other)) return;
        refused.circle = (refused.circle ?? 0) + 1;
      }
    }
    const state = rng.chance(0.04) ? "dropped" : "done";
    // The text may change between the last thing the chat read and its answer.
    if (rng.chance(0.03)) {
      world.changeText(task);
      happened += 1;
    }
    const answer = settle(chat, task, seen, state);
    if (rng.chance(0.15)) settle(chat, task, seen, state);
    if (answer === "text_changed") see(turn, task);
    if (answer === "settled" && task.group.underTask && rng.chance(0.9)) {
      const next = world.takeNext(task.group.underTask, chat);
      if (next) see(turn, next);
    }
  };

  const begin = (chat: number, reason: "work" | "volunteer") => {
    const news = world.chatNews(chat);
    const turn: Turn = { steps: 1 + rng.below(4), groups: news.groups, seen: new Map() };
    if (reason === "work" && news.tasks.length + news.groups.length > 0) wakes += 1;
    else turn.groups.push(...world.leftToAct(chat));
    for (const task of news.tasks) see(turn, task);
    for (const group of news.groups) {
      const told = world.news(group);
      // An earlier group of the same turn may have changed this one.
      if (!told) continue;
      const count = told.items.filter((item) => item.problem).length;
      const heard = `${group.id}/${world.askerEpoch(group)}`;
      const soFar = earlyByGroup.get(heard) ?? { messages: 0, problems: 0 };
      soFar.problems += count;
      if (told.reason === "problems") {
        early += 1;
        soFar.messages += 1;
        if (soFar.messages > 1 + Math.floor(Math.log2(soFar.problems))) {
          problems.push(`group ${group.id} sent too many messages about its problems`);
        }
      }
      earlyByGroup.set(heard, soFar);
      read(group.underTask, told.items);
      world.markTold(group, told.items);
    }
    world.chats[chat]!.running = true;
    turns.set(chat, turn);
  };

  const end = (chat: number) => {
    world.chats[chat]!.running = false;
    turns.delete(chat);
  };

  const hasWork = (chat: number) => {
    if (!goes(chat)) return false;
    if (world.workable(chat).length > 0) return true;
    const news = world.chatNews(chat);
    if (news.tasks.length + news.groups.length > 0) return true;
    return world.leftToAct(chat).length > 0;
  };

  const disturb = () => {
    if (rng.chance(0.03)) {
      const chat = rng.pick(world.chats)!;
      if (chat.can === "goes") {
        for (const task of world.tasks) {
          if (task.owner === chat.id && task.state === "open") {
            late.push({ chat: chat.id, task, epoch: task.ownerEpoch, text: task.textRevision });
          }
        }
        end(chat.id);
        chat.can = "stopped";
        happened += 1;
        if (rng.chance(0.3)) gone.add(chat.id);
      }
    }
    if (rng.chance(0.02)) {
      const chat = rng.pick(world.chats)!;
      if (chat.can === "goes") {
        end(chat.id);
        chat.can = "person";
        happened += 1;
      }
    }
    if (rng.chance(0.03)) {
      const task = rng.pick(world.tasks)!;
      if (task.state === "open") {
        world.changeText(task);
        happened += 1;
      }
    }
  };

  const comeBack = () => {
    for (const chat of world.chats) {
      if (chat.can === "goes" || gone.has(chat.id) || !rng.chance(0.03)) continue;
      chat.can = "goes";
      happened += 1;
    }
    // Not every chat can be lost: a person starts one again.
    if (gone.size === chatCount) gone.clear();
    const answer = late.length > 0 && rng.chance(0.1) ? late.splice(rng.below(late.length), 1) : [];
    for (const { chat, task, epoch, text } of answer) {
      if (task.owner !== chat || task.ownerEpoch !== epoch) {
        settle(chat, task, { epoch, text }, "done");
      }
    }
    // The last step: a top task whose owner can't go on stands with a person.
    const top = world.tasks[0]!;
    if (
      input.fault !== "nobody_at_the_top" &&
      top.state === "open" &&
      top.owner !== null &&
      world.chats[top.owner]!.can === "stopped"
    ) {
      const chat = goingChat();
      if (chat !== null) give(top, chat);
    }
  };

  create(0, null, 1);
  if (world.tasks[0]!.owner !== 0) {
    world.give(world.tasks[0]!, 0);
    given += 1;
  }
  const limit = input.tasks * 200 + 2000;
  let tick = 0;
  for (; tick < limit; tick += 1) {
    if (tick < input.tasks * 15) disturb();
    comeBack();
    const running = rng.pick([...turns.keys()]);
    if (running !== undefined && rng.chance(0.7)) {
      const turn = turns.get(running)!;
      if (turn.groups.length > 0) actOnNews(running, turn.groups.shift()!);
      else work(running, turn);
      turn.steps -= 1;
      if (turn.steps <= 0 && turn.groups.length === 0) end(running);
      continue;
    }
    const volunteer = volunteers.shift();
    if (volunteer && goes(volunteer.chat) && !turns.has(volunteer.chat)) {
      begin(volunteer.chat, "volunteer");
      const task = world.takeNext(volunteer.parent, volunteer.chat);
      if (task) see(turns.get(volunteer.chat)!, task);
      continue;
    }
    const waiting = world.chats.filter((chat) => !turns.has(chat.id) && hasWork(chat.id));
    const next = rng.pick(waiting);
    if (next) {
      begin(next.id, "work");
    } else if (
      turns.size === 0 &&
      volunteers.length === 0 &&
      world.chats.every((chat) => chat.can === "goes" || gone.has(chat.id)) &&
      (world.tasks[0]!.state !== "open" ||
        input.fault === "nobody_at_the_top" ||
        goes(world.tasks[0]!.owner!))
    ) {
      break;
    }
  }

  const open = world.tasks.filter((task) => task.state === "open").length;
  if (open > 0) problems.push(`${open} of ${world.tasks.length} tasks never ended`);
  const allowed = given + world.groups.length + happened + early;
  if (wakes > allowed) problems.push(`${wakes} wakes, and at most ${allowed} are allowed`);
  return {
    problems,
    counts: {
      tasks: world.tasks.length,
      groups: world.groups.length,
      given,
      happened,
      early,
      wakes,
      refused,
    },
  };
}
