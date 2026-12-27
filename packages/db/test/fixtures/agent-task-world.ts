// Agent tasks in memory, written the plain way: every answer is worked out from
// all tasks after each change. It is the measure the database version is held to,
// so it must stay simple rather than fast.
import {
  assignmentName,
  groupIsDue,
  knowsOf,
  NEWS_WAITS_AT_MOST_MS,
  readName,
  responsibleAsker,
  resultName,
  standstill,
  type Asker,
  type OwnerNow,
  type TaskState,
} from "../../src/agent-tasks/rules";
import type { Seen } from "./agent-task-check";

/** Mistakes planted on purpose. Each must make a run fail, or the test proves nothing. */
export const TASK_FAULTS = [
  "second_stop_is_old",
  "told_counts_when_cut_off",
  "told_and_idle_stays",
  "any_wait_holds",
  "asking_a_person_passes_it_up",
  "nobody_hears_when_a_wait_is_over",
  "free_task_is_silent",
  "gives_up_unheard",
  "earlier_owner_heard_it",
  "everyone_is_told",
  "nobody_sees_the_last",
  "problems_wait_for_the_group",
  "every_problem_wakes",
  "every_result_wakes",
  "results_wait_for_what_stands",
  "results_wait_for_other_groups",
  "results_vanish_with_the_asker",
  "read_results_are_shown",
  "own_doing_is_news",
  "late_answers_count",
  "old_text_counts",
  "old_done_closes_reopened",
  "circles_allowed",
  "unread_results_ignored",
  "done_while_waiting",
  "needs_settled_again_is_old",
  "drop_forgets_needs",
  "deletion_drops_what_others_asked",
  "unread_words_are_passed_on",
  "own_change_hides_a_reopening",
] as const;
export type TaskFault = (typeof TASK_FAULTS)[number];

export type Task = {
  id: number;
  group: Group;
  state: TaskState;
  settledRevision: number;
  textRevision: number;
  readyRevision: number;
  needsRevision: number;
  owner: Chat | null;
  ownerEpoch: number;
  ownerTold: { name: string; turn: number } | null;
  /** What each chat has read of it, the newest last. */
  readBy: Map<Chat, { name: string; turn: number }[]>;
  needs: Set<Task>;
  neededBy: Set<Task>;
  under: Set<Task>;
};

/** The tasks one call created under one task. A person can ask without a chat. */
export type Group = { id: number; above: Task | null; askedBy: Chat | null; tasks: Set<Task> };

export type Chat = {
  id: number;
  now: "goes" | "stopped" | "deleted";
  stops: number;
  gaveUp: number;
  hasGivenUp: boolean;
  turn: number | null;
  /** The turn in which it chose to wait, and until when. Any new turn ends the wait. */
  wait: { turn: number; until: number } | null;
  /** The turn in which it asked a person something. Only the answer ends that. */
  asked: number | null;
};

type Told = {
  task: Task;
  name: string;
  chat: Chat;
  place: string;
  /** The group it was told of, or null for what the chat did itself. */
  group: Group | null;
  turn: number;
  at: number;
  problem: boolean;
};

export type Item = { task: Task; name: string; problem: boolean; stands: boolean };
export type GroupNews = { group: Group; items: Item[] };
export type ChatNews = { tasks: Task[]; groups: GroupNews[] };

export type SettleAnswer =
  | "settled"
  | "already_settled"
  | "not_yours"
  | "changed"
  | "still_waits"
  | "unread_results";

export class TaskWorld {
  readonly tasks: Task[] = [];
  readonly groups: Group[] = [];
  readonly chats: Chat[];
  now = 0;
  private readonly toldOf = new Map<Task, Told[]>();
  private readonly cutOff = new Set<number>();
  private readonly waited = new Set<number>();
  private turns = 0;
  private routes: Map<Group, Item[]> | null = null;
  private left: Task[] = [];
  private readonly toldIn = new Map<Group, Told[]>();
  /** Answers worked out since the last change, and who has what. */
  private readonly answers = new Map<Chat, ChatNews>();
  private answersAt = 0;
  private has: { owned: Map<Chat, Task[]>; asked: Map<Chat, Group[]> } | null = null;

  constructor(
    chatCount: number,
    readonly fault: TaskFault | null = null,
  ) {
    this.chats = Array.from({ length: chatCount }, (_, id) => ({
      id,
      now: "goes",
      stops: 0,
      gaveUp: 0,
      hasGivenUp: false,
      turn: null,
      wait: null,
      asked: null,
    }));
  }

  private changed(): void {
    this.routes = null;
    this.has = null;
    this.answers.clear();
  }

  /** The tasks each chat owns and the groups it is the asker of, in order. */
  private who() {
    if (this.has) return this.has;
    const owned = new Map<Chat, Task[]>();
    const asked = new Map<Chat, Group[]>();
    const put = <Thing>(lists: Map<Chat, Thing[]>, chat: Chat | null, item: Thing) => {
      if (!chat) return;
      const list = lists.get(chat);
      if (list) list.push(item);
      else lists.set(chat, [item]);
    };
    for (const task of this.tasks) put(owned, task.owner, task);
    for (const group of this.groups) put(asked, this.asker(group), group);
    this.has = { owned, asked };
    return this.has;
  }

  // Chats

  stop(chat: Chat): void {
    if (chat.now === "stopped" || chat.now === "deleted") return;
    this.end(chat, false);
    chat.now = "stopped";
    chat.stops += 1;
    this.changed();
  }

  /** Ends the turn with a question. Other things may still start turns meanwhile. */
  askPerson(chat: Chat): void {
    const turn = chat.turn!;
    this.end(chat, true);
    if (this.fault !== "asking_a_person_passes_it_up") {
      chat.asked = turn;
      this.waited.add(turn);
    }
    this.changed();
  }

  /** The answer starts a turn. */
  answer(chat: Chat): void {
    chat.asked = null;
    this.changed();
  }

  comeBack(chat: Chat): void {
    chat.now = "goes";
    this.changed();
  }

  delete(chat: Chat): void {
    this.end(chat, false);
    chat.now = "deleted";
    // What it asked for, or owned when the chat that asked is gone, is dropped
    // with it, unless a living chat owns it. Earlier ones wait for a person.
    const left = ({ group }: Task) => !group.askedBy || group.askedBy.now !== "deleted";
    const its = this.tasks.filter((task) => task.owner === chat || task.group.askedBy === chat);
    for (const task of its) if (task.owner === chat) task.owner = null;
    const others = this.fault === "deletion_drops_what_others_asked";
    const orphans = (others ? this.tasks : its).filter(
      (task) =>
        task.state === "open" && !task.owner && !task.group.above && (others || !left(task)),
    );
    this.settling(() => this.dropUnneeded(orphans));
    this.changed();
  }

  /** Starts a turn and hands over what the chat would be told now. */
  begin(chat: Chat): { turn: number; tasks: Task[]; groups: GroupNews[] } {
    // The wait ends first, so this turn brings again what it waited with.
    chat.wait = null;
    this.changed();
    const news = { turn: (this.turns += 1), ...this.news(chat) };
    chat.turn = news.turn;
    chat.hasGivenUp = false;
    for (const task of news.tasks) {
      task.ownerTold = { name: this.assignment(task), turn: news.turn };
      this.read(chat, task);
    }
    for (const group of news.groups) this.markTold(chat, group);
    this.changed();
    return news;
  }

  /** `waitsUntil` is how long it chose to wait, when it did. */
  end(chat: Chat, normally: boolean, waitsUntil: number | null = null): void {
    if (chat.turn === null) return;
    if (!normally) this.cutOff.add(chat.turn);
    else if (waitsUntil !== null) {
      chat.wait = { turn: chat.turn, until: waitsUntil };
      this.waited.add(chat.turn);
    }
    chat.turn = null;
    this.changed();
  }

  giveUp(chat: Chat): void {
    this.end(chat, true);
    chat.gaveUp += 1;
    chat.hasGivenUp = true;
    this.changed();
  }

  // Tasks

  create(askedBy: Chat | null, above: Task | null, items: { owner: Chat; needs: number[] }[]): Group {
    const group: Group = { id: this.groups.length, above, askedBy, tasks: new Set() };
    this.groups.push(group);
    const created: Task[] = [];
    for (const item of items) {
      const task: Task = {
        id: this.tasks.length,
        group,
        state: "open",
        settledRevision: 0,
        textRevision: 1,
        readyRevision: 0,
        needsRevision: 0,
        owner: item.owner,
        ownerEpoch: 1,
        ownerTold: null,
        readBy: new Map(),
        needs: new Set(),
        neededBy: new Set(),
        under: new Set(),
      };
      this.tasks.push(task);
      created.push(task);
      group.tasks.add(task);
      above?.under.add(task);
      // Needs name earlier tasks of the same call by their place in it.
      for (const index of item.needs) this.addNeed(task, created[index]!);
      if (askedBy) this.read(askedBy, task);
      this.knows(askedBy, task, task.needsRevision);
    }
    this.changed();
    return group;
  }

  /** `by` is the chat that does it, if it isn't a person. */
  give(task: Task, owner: Chat | null, by: Chat | null = null): boolean {
    if (by && task.owner !== by && !this.asksFor(by, task)) return false;
    const known = this.had(by, task);
    if (known === null) return false;
    task.owner = owner;
    task.ownerEpoch += 1;
    this.knows(by, task, known);
    this.changed();
    return true;
  }

  /** Notes that a chat reads a task as it is now, or knows an older state of its needs. */
  read(chat: Chat, task: Task, needsRevision = task.needsRevision): void {
    if (chat.turn === null) return;
    const rows = task.readBy.get(chat) ?? [];
    rows.push({ name: readName({ ...task, needsRevision }), turn: chat.turn });
    task.readBy.set(chat, rows);
  }

  /** What a chat that is about to change a task knows of it. A person sees it. */
  private had(by: Chat | null, task: Task): number | null {
    if (!by) return task.needsRevision;
    const rows = (task.readBy.get(by) ?? []).filter(({ turn }) => !this.cutOff.has(turn));
    const known = knowsOf(rows.at(-1)?.name ?? null, task);
    return this.fault === "unread_words_are_passed_on" ? (known ?? -1) : known;
  }

  /** Whether the chat asked for this task, or for any it is part of. */
  private asksFor(chat: Chat, task: Task): boolean {
    return this.wayUp(task).some((group) => this.asker(group) === chat);
  }

  /** What a chat did itself in its running turn, it needn't be told, if it knew the rest. */
  private knows(by: Chat | null, task: Task, before: number | null): void {
    if (!by || by.turn === null || this.fault === "own_doing_is_news") return;
    const known = this.fault === "own_change_hides_a_reopening" ? task.needsRevision : before;
    if (known !== null) this.read(by, task, known);
    if (known === task.needsRevision && task.owner === by) {
      task.ownerTold = { name: this.assignment(task), turn: by.turn };
    }
    if (task.state === "open" || this.asker(task.group) !== by) return;
    this.record(by, task, resultName(task), task.group, null, false);
  }

  changeText(task: Task, by: Chat | null = null): boolean {
    if (task.state !== "open" || (by && !this.asksFor(by, task))) return false;
    const known = this.had(by, task);
    if (known === null) return false;
    task.textRevision += 1;
    this.knows(by, task, known);
    this.changed();
    return true;
  }

  /** False when the link would make a circle, counting both "part of" and "needs". */
  addNeed(task: Task, needed: Task): boolean {
    if (this.fault !== "circles_allowed" && this.waitsOn(needed, task)) return false;
    task.needs.add(needed);
    needed.neededBy.add(task);
    this.changed();
    return true;
  }

  /** `seen` is what the chat had been told of the task when it answered. */
  settle(chat: Chat, task: Task, seen: string, state: "done" | "dropped"): SettleAnswer {
    if (task.owner !== chat && this.fault !== "late_answers_count") return "not_yours";
    if (task.state !== "open") return "already_settled";
    const [epoch, text, settled, needs] = seen.split(".").map(Number);
    if (epoch !== task.ownerEpoch && this.fault !== "late_answers_count") return "not_yours";
    if (text !== task.textRevision && this.fault !== "old_text_counts") return "changed";
    if (settled !== task.settledRevision && this.fault !== "old_done_closes_reopened") {
      return "changed";
    }
    if (needs !== task.needsRevision && this.fault !== "needs_settled_again_is_old") {
      return "changed";
    }
    if (state === "done") {
      if (this.waits(task) && this.fault !== "done_while_waiting") return "still_waits";
      const unread = this.groupsUnder(task)
        .map((group) => ({ group, items: this.untoldResults(group) }))
        .filter(({ items }) => items.length > 0);
      if (unread.length > 0 && this.fault !== "unread_results_ignored") {
        // The answer holds them, so the owner has them now.
        for (const news of unread) this.markTold(chat, news);
        return "unread_results";
      }
    }
    this.close(task, state);
    this.knows(chat, task, task.needsRevision);
    return "settled";
  }

  /** An asker takes back what it asked for, whoever owns it. */
  drop(task: Task, by: Chat | null = null): boolean {
    if (task.state !== "open" || (by && !this.asksFor(by, task))) return false;
    const known = this.had(by, task);
    this.close(task, "dropped");
    this.knows(by, task, known);
    return true;
  }

  private close(task: Task, state: "done" | "dropped"): void {
    this.settling(() => {
      task.state = state;
      task.settledRevision += 1;
      if (state === "dropped") this.dropUnneeded([...task.under]);
    });
  }

  /** Counts what no longer waits after a change that settles tasks. */
  private settling(change: () => void): void {
    const waited = this.waiting();
    const needing = waited.filter((task) => this.needsOpen(task));
    change();
    for (const task of waited) {
      if (task.state === "open" && !this.waits(task)) task.readyRevision += 1;
    }
    for (const task of needing) {
      if (task.state === "open" && !this.needsOpen(task)) task.needsRevision += 1;
    }
    this.changed();
  }

  /** Drops open tasks and what is under them, except what others still need. */
  private dropUnneeded(tasks: Task[]): void {
    const inside = new Set<Task>();
    const collect = (task: Task) => {
      if (task.state === "open") inside.add(task);
      for (const under of task.under) collect(under);
    };
    for (const task of tasks) collect(task);
    // Kept: needed from outside, and whatever a kept task waits for in its turn.
    const kept = new Set<Task>();
    const keep = (task: Task) => {
      if (!inside.has(task) || kept.has(task)) return;
      kept.add(task);
      for (const under of task.under) keep(under);
      if (this.fault !== "drop_forgets_needs") for (const need of task.needs) keep(need);
    };
    for (const task of inside) {
      const wanted = [...task.neededBy].some(
        (other) => other.state === "open" && !inside.has(other),
      );
      if (wanted) keep(task);
    }
    for (const task of inside) {
      if (kept.has(task)) continue;
      task.state = "dropped";
      task.settledRevision += 1;
    }
    for (const task of kept) {
      // Up past everything that was dropped.
      let place = task.group;
      while (place.above && place.above.state !== "open") place = place.above.group;
      if (place !== task.group) this.moveUp(task, place);
    }
  }

  /** A task that gets another place becomes a group of its own. */
  private moveUp(task: Task, to: Group): void {
    task.group.above?.under.delete(task);
    task.group.tasks.delete(task);
    const group: Group = {
      id: this.groups.length,
      above: to.above,
      askedBy: to.askedBy,
      tasks: new Set([task]),
    };
    this.groups.push(group);
    task.group = group;
    group.above?.under.add(task);
  }

  reopen(task: Task, by: Chat | null = null): boolean {
    if (task.state === "open" || (by && !this.asksFor(by, task))) return false;
    if (task.group.above && task.group.above.state !== "open") return false;
    const known = this.had(by, task);
    if (known === null) return false;
    task.state = "open";
    task.settledRevision += 1;
    this.knows(by, task, known);
    this.changed();
    return true;
  }

  // What is worked out

  assignment(task: Task): string {
    return assignmentName(task);
  }

  waits(task: Task): boolean {
    return this.waitsUnder(task) || this.needsOpen(task);
  }

  private needsOpen(task: Task): boolean {
    return [...task.needs].some((need) => need.state === "open");
  }

  private waitsUnder(task: Task): boolean {
    return [...task.under].some((under) => under.state === "open");
  }

  private waiting(): Task[] {
    return this.tasks.filter((task) => task.state === "open" && this.waits(task));
  }

  groupsUnder(task: Task): Group[] {
    return [...new Set([...task.under].map((under) => under.group))];
  }

  private ownerNow(task: Task): OwnerNow {
    const { owner } = task;
    if (!owner) return this.fault === "free_task_is_silent" ? { kind: "goes" } : { kind: "nobody" };
    if (owner.now === "stopped") {
      return {
        kind: "stopped",
        event: this.fault === "second_stop_is_old" ? "0" : String(owner.stops),
      };
    }
    // What it hasn't heard of yet starts it, so it can't have given that up.
    const heard = !this.unheard(task) || this.fault === "gives_up_unheard";
    if (owner.hasGivenUp && owner.turn === null && !this.isWaiting(owner) && heard) {
      return { kind: "gave_up", event: String(owner.gaveUp) };
    }
    return { kind: "goes" };
  }

  /** Its owner still has to be told of the task as it is now. */
  private unheard({ ownerTold, ...task }: Task): boolean {
    return ownerTold?.name !== assignmentName(task) || this.cutOff.has(ownerTold.turn);
  }

  standstill(task: Task): string | null {
    return standstill({ ...task, waits: this.waits(task), owner: this.ownerNow(task) });
  }

  isWaiting(chat: Chat): boolean {
    return this.waitTurns(chat).length > 0;
  }

  /** The turns in which it chose to wait or asked a person, while it still waits for that. */
  waitTurns(chat: Chat): number[] {
    return [chat.wait?.turn ?? null, chat.asked].filter((turn) => turn !== null);
  }

  asker(group: Group): Chat | null {
    const chat = group.above ? group.above.owner : group.askedBy;
    return chat?.now === "deleted" ? null : chat;
  }

  /** What makes a chat the asker of a group. A new owner above is a new place. */
  private place(group: Group): string {
    if (!group.above) return "asked";
    if (this.fault === "earlier_owner_heard_it") return `${group.above.id}`;
    return `${group.above.id}/${group.above.ownerEpoch}`;
  }

  /** The groups a task is in on its way up, the nearest first. */
  private wayUp(task: Task): Group[] {
    const groups = [task.group];
    for (let above = task.group.above; above; above = above.group.above) groups.push(above.group);
    return groups;
  }

  /** Each time a chat was told this in one of these places, in a turn that wasn't cut off. */
  private toldRows(task: Task, name: string, chat: Chat, places: string[]): Told[] {
    return (this.toldOf.get(task) ?? []).filter(
      (told) =>
        told.name === name &&
        places.includes(told.place) &&
        (told.chat === chat || this.fault === "earlier_owner_heard_it") &&
        (!this.cutOff.has(told.turn) || this.fault === "told_counts_when_cut_off"),
    );
  }

  private heard(task: Task, name: string, chat: Chat, places: string[]): Asker["heard"] {
    let heard: Asker["heard"] = "untold";
    for (const { turn } of this.toldRows(task, name, chat, places)) {
      if (turn === chat.turn || this.waitTurns(chat).includes(turn)) return "acting";
      if (this.waited.has(turn) && this.fault !== "nobody_hears_when_a_wait_is_over") continue;
      heard = "passed";
    }
    if (heard === "passed" && this.fault === "told_and_idle_stays") return "acting";
    if (heard === "passed" && this.fault === "any_wait_holds" && this.isWaiting(chat)) return "acting";
    return heard;
  }

  /** Standing tasks by the group through which their responsible chat must be told. */
  private route(): Map<Group, Item[]> {
    if (this.routes) return this.routes;
    this.routes = new Map();
    this.left = [];
    for (const task of this.tasks) {
      const name = this.standstill(task);
      if (!name) continue;
      const way = this.wayUp(task);
      const askers = way.map((group) => {
        const chat = this.asker(group);
        if (!chat) return { canGoOn: false, gaveUpOnIt: false, heard: "untold" as const };
        const places = way.filter((other) => this.asker(other) === chat).map((g) => this.place(g));
        return {
          canGoOn: chat.now !== "stopped",
          gaveUpOnIt: chat === task.owner,
          heard: this.heard(task, name, chat, places),
        };
      });
      const item = { task, name, problem: true, stands: true };
      const found = responsibleAsker(askers);
      if (!found) this.left.push(task);
      else if (found.tell) this.add(way[found.index]!, item);
      if (this.fault === "everyone_is_told" && found?.tell && way[found.index + 1]) {
        this.add(way[found.index + 1]!, item);
      }
    }
    return this.routes;
  }

  private add(group: Group, item: Item): void {
    const items = this.routes!.get(group) ?? [];
    items.push(item);
    this.routes!.set(group, items);
  }

  /** Tasks that stand still with no chat left to act. A person sees them. */
  shown(): Task[] {
    this.route();
    return this.fault === "nobody_sees_the_last" ? [] : this.left;
  }

  /** Results of top tasks that the chat that asked hasn't been told and can't be. A person sees them. */
  shownResults(): Task[] {
    if (this.fault === "results_vanish_with_the_asker") return [];
    return this.tasks.filter((task) => {
      if (task.state === "open" || task.group.above) return false;
      const chat = task.group.askedBy;
      if (!chat || (chat.now === "deleted" && this.fault === "read_results_are_shown")) return true;
      const told = this.toldRows(task, resultName(task), chat, [this.place(task.group)]);
      return chat.now !== "goes" && told.length === 0;
    });
  }

  /** Nothing that its open tasks wait for, wherever it is, can be worked on. */
  private atRest(group: Group): boolean {
    const isOpen = (task: Task) => task.state === "open";
    const waitedFor = new Set([...group.tasks].filter(isOpen));
    if (this.fault !== "results_wait_for_other_groups") {
      for (const task of waitedFor) {
        for (const other of [...task.needs, ...task.under]) if (isOpen(other)) waitedFor.add(other);
      }
    }
    const ready = [...waitedFor].filter((task) => !this.waits(task));
    return ready.length > 0 && ready.every((task) => this.standstill(task) !== null);
  }

  untoldResults(group: Group): Item[] {
    const chat = this.asker(group);
    if (!chat) return [];
    return [...group.tasks].flatMap((task) => {
      if (task.state === "open") return [];
      const name = resultName(task);
      if (this.toldRows(task, name, chat, [this.place(group)]).length > 0) return [];
      return [{ task, name, problem: task.state === "dropped", stands: false }];
    });
  }

  private groupNews(group: Group): GroupNews | null {
    if (group.above && group.above.state !== "open") return null;
    const chat = this.asker(group);
    if (!chat) return null;
    const items = [...(this.route().get(group) ?? []), ...this.untoldResults(group)];
    if (items.length === 0) return null;
    const heard = (this.toldIn.get(group) ?? []).filter(
      (told) =>
        told.chat === chat &&
        told.place === this.place(group) &&
        !this.cutOff.has(told.turn),
    );
    const untoldProblems = items.filter((item) => item.problem).length;
    const last = Math.max(...heard.map((told) => told.at));
    const due = groupIsDue({
      untoldProblems: this.fault === "problems_wait_for_the_group" ? 0 : untoldProblems,
      untoldResults: items.length - untoldProblems,
      problemsTold:
        this.fault === "every_problem_wakes" ? 0 : heard.filter((told) => told.problem).length,
      msSinceTold: heard.length === 0 ? null : this.now - last,
      allSettled:
        this.fault === "every_result_wakes" ||
        [...group.tasks].every((task) => task.state !== "open"),
      atRest: this.fault !== "results_wait_for_what_stands" && this.atRest(group),
    });
    return due ? { group, items } : null;
  }

  /** What a chat would be told if its turn started now. */
  news(chat: Chat): ChatNews {
    if (this.answersAt !== this.now) this.answers.clear();
    this.answersAt = this.now;
    const news = this.answers.get(chat) ?? this.newsNow(chat);
    this.answers.set(chat, news);
    return news;
  }

  private newsNow(chat: Chat): ChatNews {
    if (chat.now === "stopped" || chat.now === "deleted") return { tasks: [], groups: [] };
    return {
      tasks: this.workable(chat).filter((task) => this.unheard(task)),
      groups: (this.who().asked.get(chat) ?? []).flatMap((group) => this.groupNews(group) ?? []),
    };
  }

  private markTold(chat: Chat, { group, items }: GroupNews): void {
    for (const { task, name, problem } of items) {
      this.record(chat, task, name, group, group, problem);
    }
    this.changed();
  }

  private record(
    chat: Chat,
    task: Task,
    name: string,
    at: Group,
    group: Group | null,
    problem: boolean,
  ): void {
    const place = this.place(at);
    const told = { task, name, chat, place, group, turn: chat.turn!, at: this.now, problem };
    this.toldOf.set(task, [...(this.toldOf.get(task) ?? []), told]);
    if (group) this.toldIn.set(group, [...(this.toldIn.get(group) ?? []), told]);
    this.changed();
  }

  /** Tasks the chat can work on now. */
  workable(chat: Chat): Task[] {
    const owned = this.who().owned.get(chat) ?? [];
    return owned.filter((task) => task.state === "open" && !this.waits(task));
  }

  /** Whether `from` can only be finished after `to`, following both kinds of links. */
  private waitsOn(from: Task, to: Task): boolean {
    const seen = new Set<Task>([from]);
    const next = [from];
    while (next.length > 0) {
      const task = next.pop()!;
      if (task === to) return true;
      for (const other of [...task.needs, ...task.under]) {
        if (seen.has(other)) continue;
        seen.add(other);
        next.push(other);
      }
    }
    return false;
  }

  /** The bare facts, for the check that knows nothing of the rules. */
  seen(): Seen {
    return {
      now: this.now,
      longestHold: NEWS_WAITS_AT_MOST_MS,
      chats: new Map(
        this.chats
          .filter((chat) => chat.now !== "deleted")
          .map((chat) => [
            chat.id,
            { ...chat, stopped: chat.now === "stopped", waitTurns: this.waitTurns(chat) },
          ]),
      ),
      tasks: new Map(
        this.tasks.map((task) => [
          task.id,
          {
            id: task.id,
            open: task.state === "open",
            settled: task.settledRevision,
            owner: task.owner?.id ?? null,
            ownerHeard: task.owner !== null && !this.news(task.owner).tasks.includes(task),
            epoch: task.ownerEpoch,
            waitsFor: [...task.needs, ...task.under].map((other) => other.id),
            above: task.group.above?.id ?? null,
            askedBy: task.group.askedBy?.now === "deleted" ? null : (task.group.askedBy?.id ?? null),
          },
        ]),
      ),
      offers: (chat) =>
        new Set(
          this.news(this.chats[chat]!).groups.flatMap(({ items }) =>
            items.filter((item) => item.stands).map((item) => item.task.id),
          ),
        ),
      shown: new Set(this.shown().map((task) => task.id)),
    };
  }
}
