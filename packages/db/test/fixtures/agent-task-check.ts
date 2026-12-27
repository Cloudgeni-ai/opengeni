// Watches agent tasks from outside and says where the rule is broken:
//
//   For every open task that stands still, exactly one chat is responsible for
//   the next step: the nearest one, from its owner up through the askers, that
//   can go on and hasn't been told of this standstill in a turn that ended
//   normally. If no chat is left, it is shown to the person.
//
// It shares nothing with src/agent-tasks/rules.ts on purpose. It reads only what
// is there (who owns what, which chats can go on, which turns ended) and keeps its
// own numbers, so a mistake in the rules can't hide itself.

export type SeenChat = {
  id: number;
  /** Can't start a turn. A deleted chat is no longer there at all. */
  stopped: boolean;
  /** Rises each time it stops. */
  stops: number;
  /** Rises each time it ends its work on its own tasks with one left that it could do. */
  gaveUp: number;
  /** It has given up and nothing has started it on its tasks again. */
  hasGivenUp: boolean;
  /** Its running turn. */
  turn: number | null;
  /** The turns in which it chose to wait or asked a person, while it still waits for that. */
  waitTurns: number[];
};

export type SeenTask = {
  id: number;
  open: boolean;
  /** Rises each time it is settled or opened again. */
  settled: number;
  owner: number | null;
  /** Its owner has nothing more to be told about it, which would start it. */
  ownerHeard: boolean;
  /** Rises with every change of owner. */
  epoch: number;
  /** What it needs and what is under it. */
  waitsFor: number[];
  above: number | null;
  /** The chat that asked, for a task under no other. */
  askedBy: number | null;
};

export type Seen = {
  now: number;
  chats: Map<number, SeenChat>;
  tasks: Map<number, SeenTask>;
  /** Standing tasks each chat would be told of if its turn started now. */
  offers: (chat: number) => Set<number>;
  /** Standing tasks shown to the person because no chat is left. */
  shown: Set<number>;
  /** Longest time a problem may wait to be told together with others. */
  longestHold: number;
};

type Place = { chat: number; at: string };
type Hearing = Place & { turn: number; stand: string; task: number; when: number };

export class StandstillCheck {
  private readonly waited = new Map<number, number>();
  private readonly waiting = new Set<number>();
  /** By the standstill they were about. */
  private readonly hearings = new Map<string, Hearing[]>();
  private readonly ended = new Map<number, "cut off" | "waited" | "done">();
  /** Since when a responsible chat has been neither told nor offered to be. */
  private keptBack = new Map<string, number>();
  /** Standstills seen so far, for those who want to know that a run met some. */
  readonly stands = new Set<string>();

  turnEnded(turn: number, how: "cut off" | "waited" | "done"): void {
    this.ended.set(turn, how);
  }

  /** Names this exact standstill of a task, or null while it can move or waits. */
  standstill(seen: Seen, task: SeenTask): string | null {
    if (!task.open || task.waitsFor.some((id) => seen.tasks.get(id)!.open)) return null;
    const owner = task.owner === null ? undefined : seen.chats.get(task.owner);
    let why: string;
    if (!owner) why = "nobody";
    else if (owner.stopped) why = `stop ${owner.stops}`;
    else if (owner.hasGivenUp && task.ownerHeard && owner.turn === null && owner.waitTurns.length === 0) {
      why = `gave up ${owner.gaveUp}`;
    } else return null;
    const waits = this.waited.get(task.id) ?? 0;
    return `#${task.id}: ${why}, owner ${task.epoch}, opened ${task.settled}, waited ${waits}`;
  }

  /** Call after every change, before `told` and `check`. */
  observe(seen: Seen): void {
    for (const task of seen.tasks.values()) {
      const waits = task.open && task.waitsFor.some((id) => seen.tasks.get(id)!.open);
      if (waits && !this.waiting.has(task.id)) {
        this.waiting.add(task.id);
        this.waited.set(task.id, (this.waited.get(task.id) ?? 0) + 1);
      } else if (!waits) this.waiting.delete(task.id);
    }
  }

  told(seen: Seen, chat: number, turn: number, tasks: Iterable<number>): string[] {
    const problems: string[] = [];
    for (const id of tasks) {
      const task = seen.tasks.get(id)!;
      const stand = this.standstill(seen, task);
      const place = this.places(seen, task).find((other) => other.chat === chat);
      if (!stand || !place) {
        problems.push(`chat ${chat} was told that #${id} stands still, which isn't its concern`);
        continue;
      }
      const heard = this.hearings.get(stand) ?? [];
      this.hearings.set(stand, [...heard, { ...place, turn, stand, task: id, when: seen.now }]);
    }
    return problems;
  }

  check(seen: Seen): string[] {
    const problems: string[] = [];
    const responsibleFor = new Map<number, number | null>();
    const keptBack = new Map<string, number>();
    for (const task of seen.tasks.values()) {
      const stand = this.standstill(seen, task);
      if (!stand) continue;
      this.stands.add(stand);
      const chat = this.responsible(seen, task, stand);
      responsibleFor.set(task.id, chat?.id ?? null);
      if (chat === null) {
        if (!seen.shown.has(task.id)) problems.push(`${stand}: no chat is left and nobody sees it`);
        continue;
      }
      if (seen.shown.has(task.id)) {
        problems.push(`${stand}: shown to the person, but chat ${chat.id} can still act`);
      }
      if (this.isActing(chat, stand) || seen.offers(chat.id).has(task.id)) continue;
      // Kept back to be told together with others, but not for long.
      const key = `${stand}, chat ${chat.id}`;
      const since = this.keptBack.get(key) ?? seen.now;
      keptBack.set(key, since);
      if (seen.now - since > seen.longestHold) {
        problems.push(`${stand}: chat ${chat.id} is responsible and never hears of it`);
      }
    }
    this.keptBack = keptBack;
    for (const chat of seen.chats.values()) {
      if (chat.stopped) continue;
      for (const id of seen.offers(chat.id)) {
        if (responsibleFor.get(id) !== chat.id) {
          problems.push(`#${id}: offered to chat ${chat.id}, which isn't responsible for it`);
        }
      }
    }
    return problems;
  }

  private responsible(seen: Seen, task: SeenTask, stand: string): SeenChat | null {
    for (const { chat: id } of this.places(seen, task)) {
      const chat = seen.chats.get(id);
      if (!chat || chat.stopped) continue;
      // It gave up on this very task, so it knows.
      if (id === task.owner) continue;
      const heard = (this.hearings.get(stand) ?? []).filter(
        (hearing) => hearing.chat === id && this.holds(seen, task, hearing),
      );
      // Told and did nothing. A wait it made then is over, or still holds.
      if (heard.some(({ turn }) => chat.waitTurns.includes(turn))) return chat;
      if (!heard.some(({ turn }) => this.ended.get(turn) === "done")) return chat;
    }
    return null;
  }

  /** It was told in the running turn, or waits since the turn it was told. */
  private isActing(chat: SeenChat, stand: string): boolean {
    const heard = (this.hearings.get(stand) ?? []).filter((hearing) => hearing.chat === chat.id);
    return heard.some(
      (hearing) =>
        hearing.turn === chat.turn || chat.waitTurns.includes(hearing.turn),
    );
  }

  private holds(seen: Seen, task: SeenTask, hearing: Hearing): boolean {
    return this.places(seen, task).some(
      (place) => place.chat === hearing.chat && place.at === hearing.at,
    );
  }

  /** The askers of a task, the nearest first, each with what makes it one. */
  private places(seen: Seen, task: SeenTask): Place[] {
    const places: Place[] = [];
    for (let current = task; ; ) {
      if (current.above === null) {
        if (current.askedBy !== null) places.push({ chat: current.askedBy, at: "asked" });
        return places;
      }
      current = seen.tasks.get(current.above)!;
      if (current.owner !== null) {
        places.push({ chat: current.owner, at: `#${current.id}/${current.epoch}` });
      }
    }
  }
}
