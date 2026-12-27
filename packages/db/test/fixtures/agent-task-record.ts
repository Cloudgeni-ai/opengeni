// A TaskWorld that writes down every step played in it, and what must be true
// afterwards. The same steps can then be taken in PostgreSQL and compared.
import {
  type Chat,
  type Group,
  type SettleAnswer,
  type Task,
  TaskWorld,
} from "./agent-task-world";

/** Chats, turns and tasks by their number here. */
export type Step =
  | { do: "chat"; chat: number; row: ChatRow }
  | { do: "turn ended"; turn: number; how: "done" | "waited" | "cut_off" }
  | { do: "deleted"; chat: number }
  | { do: "begin"; now: number; chat: number; turn: number; told: string[] }
  | { do: "read"; by: Actor; task: number }
  | { do: "create"; by: Actor | null; above: number | null; items: { owner: number; needs: number[] }[] }
  | { do: "give"; by: Actor | null; task: number; owner: number | null; ok: boolean }
  | { do: "text"; by: Actor | null; task: number; ok: boolean }
  | { do: "need"; task: number; needed: number; ok: boolean }
  | {
      do: "settle";
      now: number;
      by: Actor;
      task: number;
      known: string;
      state: "done" | "dropped";
      answer: SettleAnswer;
    }
  | { do: "drop"; by: Actor | null; task: number; ok: boolean }
  | { do: "reopen"; by: Actor | null; task: number; ok: boolean }
  | { do: "check"; now: number; tasks: string[]; news: string[]; left: string; results: string };

type Actor = { chat: number; turn: number | null };
export type ChatRow = {
  stopped: string | null;
  gaveUp: string | null;
  turn: number | null;
  waitTurns: number[];
};

export const taskLine = (task: {
  id: number;
  state: string;
  owner: number | null;
  epoch: number;
  text: number;
  settled: number;
  ready: number;
  needsRevision: number;
  openNeeds: number;
  openUnder: number;
  above: number | null;
  asker: number | null;
  group: string;
}) =>
  `#${task.id} ${task.state} owner ${task.owner}/${task.epoch} text ${task.text} settled ${task.settled}` +
  ` ready ${task.ready} needs ${task.needsRevision} open ${task.openNeeds}+${task.openUnder}` +
  ` under ${task.above} asker ${task.asker} with ${task.group}`;

export const newsLines = (
  chat: number,
  news: {
    tasks: { id: number; name: string }[];
    groups: { id: number; name: string; stands: boolean; problem: boolean }[][];
  },
) => [
  ...news.tasks.map(({ id, name }) => `${chat} is given #${id} ${name}`),
  ...news.groups.map((items) =>
    [
      `${chat} hears`,
      ...items
        .map((item) => `#${item.id} ${item.stands ? "stands" : "ended"} ${item.name} ${item.problem}`)
        .sort(),
    ].join("; "),
  ),
];

export const numbers = (ids: number[]) => [...ids].sort((a, b) => a - b).join(",");

export class RecordingWorld extends TaskWorld {
  readonly steps: Step[] = [];
  /** Steps taken by another step aren't steps of their own. */
  private inside = 0;

  /** `every` is how many steps to take between two full comparisons. */
  constructor(
    chats: number,
    private readonly every = 1,
  ) {
    super(chats);
  }

  private step<T>(act: () => T, describe: (answer: T) => Step[]): T {
    this.inside += 1;
    const answer = act();
    this.inside -= 1;
    if (this.inside > 0) return answer;
    this.steps.push(...describe(answer));
    this.sinceCheck += 1;
    if (this.sinceCheck >= this.every) this.expect();
    return answer;
  }
  private sinceCheck = 0;

  /** Deleted with the last chat: top tasks and everything under them. */
  private readonly gone = new Set<Task>();
  private kept(): Task[] {
    return this.tasks.filter((task) => !this.gone.has(task));
  }
  private forget(): void {
    const left = (chat: Chat | null) => chat !== null && chat.now !== "deleted";
    for (const top of this.kept()) {
      // A person who asked without a chat is still there.
      if (top.group.above || !top.group.askedBy || left(top.group.askedBy)) continue;
      const tree = [top];
      for (const task of tree) tree.push(...task.under);
      const stays = tree.some(
        (task) =>
          task.state === "open" ||
          left(task.owner) ||
          [...task.neededBy].some((later) => later.state === "open"),
      );
      if (!stays) for (const task of tree) this.gone.add(task);
    }
  }

  private expect(): void {
    this.sinceCheck = 0;
    this.steps.push({
      do: "check",
      now: this.now,
      tasks: this.kept().map((task) =>
        taskLine({
          id: task.id,
          state: task.state,
          owner: task.owner?.id ?? null,
          epoch: task.ownerEpoch,
          text: task.textRevision,
          settled: task.settledRevision,
          ready: task.readyRevision,
          needsRevision: task.needsRevision,
          openNeeds: [...task.needs].filter((other) => other.state === "open").length,
          openUnder: [...task.under].filter((other) => other.state === "open").length,
          above: task.group.above?.id ?? null,
          asker: this.asker(task.group)?.id ?? null,
          group: numbers(
            [...task.group.tasks].filter((other) => !this.gone.has(other)).map((other) => other.id),
          ),
        }),
      ),
      news: this.chats.flatMap((chat) => this.told_(chat)).sort(),
      left: numbers(this.shown().map((task) => task.id)),
      results: numbers(
        this.shownResults()
          .filter((task) => !this.gone.has(task))
          .map((task) => task.id),
      ),
    });
  }

  private told_ = (chat: Chat): string[] => this.lines(chat, this.news(chat));
  private lines(chat: Chat, { tasks, groups }: ReturnType<TaskWorld["news"]>): string[] {
    return newsLines(chat.id, {
      tasks: tasks.map((task) => ({ id: task.id, name: this.assignment(task) })),
      groups: groups.map(({ items }) => items.map(({ task, ...item }) => ({ ...item, id: task.id }))),
    });
  }

  private chat(chat: Chat): Step {
    const idle = chat.turn === null && !this.isWaiting(chat);
    return {
      do: "chat",
      chat: chat.id,
      row: {
        stopped: chat.now === "stopped" ? String(chat.stops) : null,
        gaveUp: chat.hasGivenUp && idle ? String(chat.gaveUp) : null,
        turn: chat.turn,
        waitTurns: this.waitTurns(chat),
      },
    };
  }
  private actor = (chat: Chat): Actor => ({ chat: chat.id, turn: chat.turn });

  override stop(chat: Chat): void {
    this.step(() => super.stop(chat), () => [this.chat(chat)]);
  }
  override askPerson(chat: Chat): void {
    const turn = chat.turn!;
    this.step(() => super.askPerson(chat), () => [
      { do: "turn ended", turn, how: "waited" },
      this.chat(chat),
    ]);
  }
  override answer(chat: Chat): void {
    this.step(() => super.answer(chat), () => [this.chat(chat)]);
  }
  override comeBack(chat: Chat): void {
    this.step(() => super.comeBack(chat), () => [this.chat(chat)]);
  }
  override giveUp(chat: Chat): void {
    this.step(() => super.giveUp(chat), () => [this.chat(chat)]);
  }
  override delete(chat: Chat): void {
    this.step(
      () => {
        super.delete(chat);
        this.forget();
      },
      () => [{ do: "deleted", chat: chat.id }]);
  }
  override end(chat: Chat, normally: boolean, waitsUntil: number | null = null): void {
    if (chat.turn !== null) {
      const how = !normally ? "cut_off" : waitsUntil !== null ? "waited" : "done";
      this.steps.push({ do: "turn ended", turn: chat.turn, how });
    }
    this.step(() => super.end(chat, normally, waitsUntil), () => [this.chat(chat)]);
  }
  override begin(chat: Chat): ReturnType<TaskWorld["begin"]> {
    // The wait ends before the turn is told anything.
    chat.wait = null;
    const before = this.chat(chat);
    return this.step(
      () => super.begin(chat),
      ({ turn, ...news }) => [
        before,
        { do: "begin", now: this.now, chat: chat.id, turn, told: this.lines(chat, news).sort() },
        this.chat(chat),
      ],
    );
  }
  override read(chat: Chat, task: Task, needsRevision = task.needsRevision): void {
    this.step(
      () => super.read(chat, task, needsRevision),
      () => (chat.turn === null ? [] : [{ do: "read", by: this.actor(chat), task: task.id }]),
    );
  }
  override create(
    askedBy: Chat | null,
    above: Task | null,
    items: { owner: Chat; needs: number[] }[],
  ): Group {
    return this.step(
      () => super.create(askedBy, above, items),
      () => [
        {
          do: "create",
          by: askedBy && this.actor(askedBy),
          above: above?.id ?? null,
          items: items.map((item) => ({ owner: item.owner.id, needs: item.needs })),
        },
      ],
    );
  }
  override give(task: Task, owner: Chat | null, by: Chat | null = null): boolean {
    return this.step(
      () => super.give(task, owner, by),
      (ok) => [
        {
          do: "give",
          by: by && this.actor(by),
          task: task.id,
          owner: owner?.id ?? null,
          ok,
        },
      ],
    );
  }
  override changeText(task: Task, by: Chat | null = null): boolean {
    return this.step(
      () => super.changeText(task, by),
      (ok) => [{ do: "text", by: by && this.actor(by), task: task.id, ok }],
    );
  }
  override addNeed(task: Task, needed: Task): boolean {
    return this.step(
      () => super.addNeed(task, needed),
      (ok) => [{ do: "need", task: task.id, needed: needed.id, ok }],
    );
  }
  override settle(chat: Chat, task: Task, seen: string, state: "done" | "dropped"): SettleAnswer {
    return this.step(
      () => super.settle(chat, task, seen, state),
      (answer) => [
        { do: "settle", now: this.now, by: this.actor(chat), task: task.id, known: seen, state, answer },
      ],
    );
  }
  override drop(task: Task, by: Chat | null = null): boolean {
    if (task.state !== "open") return false;
    return this.step(
      () => super.drop(task, by),
      (ok) => [{ do: "drop", by: by && this.actor(by), task: task.id, ok }],
    );
  }
  override reopen(task: Task, by: Chat | null = null): boolean {
    return this.step(
      // One that went with the last chat can't be found any more.
      () => !this.gone.has(task) && super.reopen(task, by),
      (ok) => [{ do: "reopen", by: by && this.actor(by), task: task.id, ok }],
    );
  }
}
