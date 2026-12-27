// The call behind `task_set`: many items, all or none, in one transaction. What a
// chat may see and give to is asked outside it, because an embedding host may
// answer that, and nothing may wait for a host while it holds the locks.
import { and, eq, sql } from "drizzle-orm";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import { turnHuman } from "../inbox-execution-context";
import { runIdempotentPersistenceTransaction } from "../persistence-errors";
import * as schema from "../schema";
import { lockTurnAttemptAdmissionFenceTx } from "../session-attempt-fence";
import {
  canonicalSessionCommandHash,
  reserveSessionCommandReceipt,
  updateSessionCommandReceiptResult,
} from "../session-control/command-receipts";
import type { SessionCommandActor } from "../session-control/types";
import { lockWorkspaceInferenceControl } from "../session-control/workspace-lock";
import { anyOf } from "../sql-arrays";
import { AGENT_TASK_CALL_LIMIT, agentTaskRefusals as say, agentTaskRefusalText } from "./call-text";
import { AGENT_TASK_CHAT_FACTS } from "./chat-facts";
import type { AgentTaskScope } from "./facts";
import { tellAgentTaskNews } from "./news";
import { AGENT_TASK_NEWS_ROOM, agentTaskNewsText } from "./news-text";
import {
  type AgentTaskActor,
  type AgentTaskAnswer,
  agentTaskAssignmentKnownTo,
  agentTaskCircle,
  type AgentTaskRow,
  asksFor,
  changeAgentTaskText,
  createAgentTasks,
  dropAgentTask,
  giveAgentTask,
  linkAgentTasks,
  lock,
  moveAgentTask,
  noteOnAgentTask,
  read,
  reopenAgentTask,
  setAgentTaskNeeds,
  settleAgentTask,
} from "./write";

/** One item of `task_set`, as the agent gives it. */
export type AgentTaskItem = {
  task?: string | undefined;
  key?: string | undefined;
  title?: string | undefined;
  text?: string | undefined;
  to?: string | undefined;
  under?: string | undefined;
  needs?: string[] | undefined;
  state?: "open" | "done" | "dropped" | undefined;
  say?: string | undefined;
};

/** Which of these chats the caller may read, and which it may send a message. */
export type AgentTaskReach = Record<
  "read" | "message",
  (chats: string[]) => Promise<ReadonlySet<string>>
>;

export type AgentTaskCall = AgentTaskScope & {
  actor: Extract<SessionCommandActor, { type: "agent_attempt" }>;
  /** The same for a repeated call, which then gets the same answer. */
  operationKey: string;
  items: AgentTaskItem[];
  reach: AgentTaskReach;
};

/** `text` is what the agent reads. */
export type AgentTaskCallAnswer = { ok: boolean; text: string };

class Refused extends Error {
  constructor(
    readonly text: string,
    readonly item: number | null = null,
    readonly unread: Extract<AgentTaskAnswer, { why: "unread_results" }>["unread"] = [],
  ) {
    super(text);
  }
}

/** Chats whose rights haven't been asked. The call is taken back, and made again with the answer. */
class MustAsk extends Error {
  constructor(readonly chats: string[]) {
    super("An agent task names chats whose access is not known yet");
  }
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const NUMBER = /^#?0*([1-9]\d{0,8})$/;

/** A task's number, given as `120` or `#120`. Anything else names it by its key. */
export function agentTaskNumber(ref: string): number | null {
  const [, digits] = NUMBER.exec(ref.trim()) ?? [];
  return digits === undefined ? null : Number(digits);
}

export async function callAgentTasks(
  db: Database,
  input: AgentTaskCall,
): Promise<AgentTaskCallAnswer | "replaced"> {
  const receivers = [
    ...new Set(input.items.flatMap(({ to }) => (to && UUID.test(to) ? [to.toLowerCase()] : []))),
  ].filter((id) => id !== input.actor.sessionId);
  const mayMessage =
    receivers.length > 0 ? await input.reach.message(receivers) : new Set<string>();
  const mayRead = new Map<string, boolean>();
  for (;;) {
    try {
      return await runIdempotentPersistenceTransaction(
        { stage: "agent_tasks.call", eventTypes: [] },
        () =>
          // Without a person: rights are checked here, and a hidden task would not be counted.
          withWorkspaceRls(db, input.workspaceId, async (scoped) =>
            scoped.transaction((tx) =>
              answerOnce(tx as unknown as Database, input, receivers, mayMessage, mayRead),
            ),
          ),
      );
    } catch (error) {
      if (!(error instanceof MustAsk)) throw error;
      const allowed = await input.reach.read(error.chats);
      for (const id of error.chats) mayRead.set(id, allowed.has(id));
    }
  }
}

async function answerOnce(
  tx: Database,
  input: AgentTaskCall,
  receivers: string[],
  mayMessage: ReadonlySet<string>,
  mayRead: ReadonlyMap<string, boolean>,
): Promise<AgentTaskCallAnswer | "replaced"> {
  const { accountId, workspaceId, actor, items } = input;
  const scope = { accountId, workspaceId };
  await lockWorkspaceInferenceControl(tx, workspaceId, "share");
  await tx.execute(sql`select id from sessions
    where workspace_id = ${workspaceId} and ${anyOf(sql`id`, [actor.sessionId, ...receivers].sort(), "uuid")}
    order by id for key share`);
  const fence = await lockTurnAttemptAdmissionFenceTx(tx, { workspaceId, ...actor });
  if (!fence.allowed) return "replaced";
  const { receipt, replay } = await reserveSessionCommandReceipt(tx, {
    ...scope,
    actor,
    action: "agent.tasks",
    targetSessionId: actor.sessionId,
    targetTurnId: null,
    operationKey: input.operationKey,
    canonicalRequestHash: canonicalSessionCommandHash({ items }),
  });
  if (replay) return receipt.result as AgentTaskCallAnswer;

  const { sessionTurns: turn } = schema;
  const [runsFor] = await tx
    .select({
      initiatingHumanSubjectId: turn.initiatingHumanSubjectId,
      initiatorKind: turn.initiatorKind,
      initiatorSubjectId: turn.initiatorSubjectId,
    })
    .from(turn)
    .where(and(eq(turn.workspaceId, workspaceId), eq(turn.id, actor.turnId)));
  const { sessionId, turnId } = actor;
  const person = turnHuman(runsFor!);
  const by = { sessionId, turnId, subjectId: person, authority: null };
  let answer: AgentTaskCallAnswer;
  try {
    const text = await tx.transaction((inner) =>
      new Call(inner as unknown as Database, scope, by, mayMessage, mayRead).make(items),
    );
    answer = { ok: true, text };
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    let { text } = error;
    if (error.unread.length > 0) {
      const news = { assignments: [], groups: error.unread };
      const words = await agentTaskNewsText(tx, scope, person, news, AGENT_TASK_NEWS_ROOM);
      if (!words) throw new Error("Unread results of an agent task have no words");
      // Said by this answer, though the call itself was taken back.
      await tellAgentTaskNews(tx, scope, { sessionId, turnId }, words.news, new Date());
      text = `${text}\n\n${words.text}`;
    }
    const place = items.length > 1 && error.item !== null ? error.item + 1 : null;
    answer = { ok: false, text: agentTaskRefusalText(text, place) };
  }
  await updateSessionCommandReceiptResult(tx, receipt.id, { result: answer });
  return answer;
}

/** A task an item names: one that exists, or a new one of the same call, by its place. */
type Named = { id: string; name: string } | { place: number };

type Creation = {
  place: number;
  item: AgentTaskItem & { title: string };
  owner: string;
  under: Named | null;
  needs: Named[];
};

class Call {
  /** By number, and by key for those of this chat. */
  private readonly byKey = new Map<string, { id: string; number: number; state: string }>();
  private readonly newKeys = new Map<string, number>();
  private readonly made = new Map<number, { id: string; number: number }>();

  constructor(
    private readonly tx: Database,
    private readonly scope: AgentTaskScope,
    private readonly by: AgentTaskActor & { sessionId: string; turnId: string },
    private readonly mayMessage: ReadonlySet<string>,
    private readonly mayRead: ReadonlyMap<string, boolean>,
  ) {}

  async make(items: readonly AgentTaskItem[]): Promise<string> {
    const { tx, scope, by } = this;
    await lock(tx, scope, [by.sessionId]);
    const [workspace] = await rawRows<{ on: boolean }>(
      tx,
      sql`select coalesce(settings -> 'agentTasksEnabled' = 'true'::jsonb, false) as "on"
        from workspaces where id = ${scope.workspaceId}`,
    );
    if (!workspace?.on) throw new Refused(say.off());
    if (items.filter((item) => item.task !== undefined).length > AGENT_TASK_CALL_LIMIT) {
      throw new Refused(say.too_many());
    }
    await this.readKeys(items);

    const lines: string[] = [];
    const creations: Creation[] = [];
    const mine = await this.openTasksOfMine();
    let unplaced = false;
    for (const [place, item] of items.entries()) {
      if (item.task !== undefined) continue;
      const same = item.key === undefined ? undefined : this.byKey.get(item.key);
      if (same) {
        lines.push(
          `#${same.number} already has the key "${item.key}" and is ${same.state}, so no new task was made and nothing in it was changed.`,
        );
        continue;
      }
      const creation = await this.plan(place, item);
      if (creation.under === null && mine.length === 1) {
        creation.under = { id: mine[0]!.id, name: `#${mine[0]!.number}` };
      }
      unplaced ||= creation.under === null && mine.length > 1;
      creations.push(creation);
    }
    lines.unshift(...(await this.create(creations)));
    if (unplaced) {
      const some = mine.slice(0, 5).map(({ number }) => `#${number}`);
      const more = mine.length > some.length ? " and others" : "";
      lines.push(
        `You own several tasks (${some.join(", ")}${more}), so tasks without under are part of none. To place one, set under on it.`,
      );
    }

    const waits: string[] = creations.flatMap(({ place, needs }) =>
      needs.length > 0 ? [this.made.get(place)!.id] : [],
    );
    const changed: string[] = [];
    for (const [place, item] of items.entries()) {
      if (item.task === undefined) continue;
      const task = await this.change(place, item);
      if (item.needs !== undefined) waits.push(task.id);
      if (!changed.includes(`#${task.number}`)) changed.push(`#${task.number}`);
    }
    if (changed.length > 0) lines.push(`Changed ${changed.join(", ")}.`);
    const circle = await agentTaskCircle(tx, scope, waits);
    if (circle) throw new Refused(say.circle(circle.map((number) => this.asGiven(number))));
    return lines.join("\n");
  }

  private async readKeys(items: readonly AgentTaskItem[]): Promise<void> {
    const keys = items.flatMap(({ task, key, under, needs }) =>
      [task, key, under, ...(needs ?? [])].filter(
        (ref): ref is string => ref !== undefined && agentTaskNumber(ref) === null,
      ),
    );
    if (keys.length === 0) return;
    const rows = await rawRows<{ key: string; id: string; number: number; state: string }>(
      this.tx,
      sql`select key, id, number, state from agent_tasks
        where workspace_id = ${this.scope.workspaceId} and key_session_id = ${this.by.sessionId}
          and ${anyOf(sql`key`, [...new Set(keys)], "text")}`,
    );
    for (const { key, ...task } of rows) this.byKey.set(key, task);
    for (const [place, { task, key }] of items.entries()) {
      if (task !== undefined || key === undefined || this.byKey.has(key)) continue;
      if (agentTaskNumber(key) !== null) throw new Refused(say.number_key(), place);
      if (this.newKeys.has(key)) throw new Refused(say.same_key(key), place);
      this.newKeys.set(key, place);
    }
  }

  private openTasksOfMine() {
    return rawRows<{ id: string; number: number }>(
      this.tx,
      sql`select id, number from agent_tasks
        where workspace_id = ${this.scope.workspaceId} and owner_session_id = ${this.by.sessionId}
          and state = 'open' order by number limit 6`,
    );
  }

  private async plan(place: number, item: AgentTaskItem): Promise<Creation> {
    const { title, to = "me" } = item;
    if (!title?.trim()) throw new Refused(say.no_title(), place);
    if ((item.state ?? "open") !== "open" || item.say !== undefined) {
      throw new Refused(say.new_is_open(), place);
    }
    if (to === "back") throw new Refused(say.new_back(), place);
    const owner = await this.receiver(place, to);
    const under = item.under === undefined ? null : await this.named(place, item.under);
    const needs: Named[] = [];
    for (const ref of item.needs ?? []) needs.push(await this.named(place, ref));
    if ([under, ...needs].some((other) => other && "place" in other && other.place === place)) {
      throw new Refused(say.waits_for_itself("A task"), place);
    }
    return { place, item: { ...item, title }, owner, under, needs };
  }

  /** Creates the tasks, those under another new one after it, and lets them wait for what they need. */
  private async create(creations: readonly Creation[]): Promise<string[]> {
    const { tx, scope, by } = this;
    const lines: string[] = [];
    let left = [...creations];
    while (left.length > 0) {
      const groups = new Map<string | null, Creation[]>();
      const later: Creation[] = [];
      for (const creation of left) {
        const above = creation.under && this.idOf(creation.under);
        if (above === undefined) later.push(creation);
        else groups.set(above, [...(groups.get(above) ?? []), creation]);
      }
      if (groups.size === 0) {
        throw new Refused(say.circle(later.map(({ item }) => `"${item.key}"`)));
      }
      for (const [above, group] of groups) {
        const tasks = group.map(({ item, owner }) => ({
          title: item.title.trim(),
          body: item.text ?? "",
          owner,
          key: item.key ?? null,
        }));
        const created = await createAgentTasks(tx, scope, by, above, tasks);
        const [first] = group;
        if (!created.ok) {
          const name = first!.under ? this.nameOf(first!.under) : "";
          const why = {
            no_task: () => say.no_task(name),
            not_allowed: () => say.may_not_add(name),
            settled_above: () => say.settled_above(name),
            private: () => say.private("this task"),
          }[created.why]();
          throw new Refused(why, group.length === 1 ? first!.place : null);
        }
        for (const [index, { place }] of group.entries())
          this.made.set(place, created.tasks[index]!);
        const numbers = created.tasks.map(({ number }) => number);
        const which =
          numbers.length === 1
            ? `#${numbers[0]}`
            : `#${numbers[0]} to #${numbers.at(-1)}, in the order given`;
        lines.push(
          `Created ${which}${first!.under ? `, under ${this.nameOf(first!.under)}` : ""}.`,
        );
      }
      left = later;
    }
    const links = creations.flatMap(({ place, needs }) =>
      needs.map((other) => ({ task: this.made.get(place)!.id, needs: this.idOf(other)! })),
    );
    if (links.length > 0) await linkAgentTasks(tx, scope, links);
    return lines;
  }

  private async change(place: number, item: AgentTaskItem): Promise<AgentTaskRow> {
    const { tx, scope, by } = this;
    const refuse = (text: string) => new Refused(text, place);
    const task = await this.visible(place, item.task!);
    const name = `#${task.number}`;
    const did = async (made: Promise<AgentTaskAnswer>, not: (task: string) => string) => {
      const answer = await made;
      if (!answer.ok) throw await this.refusal(place, task, answer, not);
    };
    const { title, text: body, state } = item;
    const words = item.say?.trim() ? item.say : undefined;
    const others = [title, body, item.to, item.under, item.needs].some((it) => it !== undefined);
    if (item.key !== undefined && this.byKey.get(item.key)?.id !== task.id) {
      throw refuse(say.keep_key());
    }
    if (!others && state === undefined && words === undefined) throw refuse(say.nothing(name));

    const taskId = task.id;
    const facts = AGENT_TASK_CHAT_FACTS;
    if (state === "done" || state === "dropped") {
      if (others) throw refuse(say.only_close(name));
      if (words === undefined) {
        throw refuse(state === "done" ? say.no_result(name) : say.no_reason(name));
      }
      if (task.owner !== by.sessionId && state === "dropped") {
        await did(dropAgentTask(tx, scope, facts, by, { taskId, say: words }), say.may_not_drop);
      } else {
        const known = await agentTaskAssignmentKnownTo(tx, scope, facts, taskId, by.sessionId);
        const word = { taskId, state, say: words, known };
        await did(settleAgentTask(tx, scope, facts, by, word), say.may_not_drop);
      }
      return task;
    }

    const opens = state === "open" && (task.state !== "open" || !others);
    if (opens) {
      if (words === undefined && task.state !== "open") throw refuse(say.no_missing(name));
      const reopened = reopenAgentTask(tx, scope, facts, by, { taskId, say: words ?? "" });
      await did(reopened, say.may_not_change);
    }
    if (title !== undefined || body !== undefined) {
      if (title !== undefined && !title.trim()) throw refuse(say.no_title());
      const change = { taskId, title: title?.trim(), body };
      await did(changeAgentTaskText(tx, scope, facts, by, change), say.may_not_change);
    }
    if (item.needs !== undefined) {
      const needs: string[] = [];
      for (const ref of item.needs) needs.push(this.idOf(await this.named(place, ref))!);
      if (needs.includes(taskId)) throw refuse(say.waits_for_itself(name));
      const all = [...new Set(needs)];
      await did(setAgentTaskNeeds(tx, scope, by, { taskId, needs: all }), say.may_not_change);
    }
    if (item.under !== undefined) await this.move(place, task, item.under);
    let said = opens;
    if (item.to !== undefined) {
      const owner = await this.newOwner(place, task, item.to);
      if (owner !== task.owner || owner !== by.sessionId) {
        const over = words !== undefined && !said ? { say: words } : {};
        await did(
          giveAgentTask(tx, scope, facts, by, { taskId, owner, ...over }),
          say.may_not_give,
        );
        said = true;
      }
    }
    if (words !== undefined && !said) await noteOnAgentTask(tx, scope, by, { taskId, say: words });
    return task;
  }

  private async move(place: number, task: AgentTaskRow, ref: string): Promise<void> {
    const { tx, scope, by } = this;
    const above = await this.named(place, ref);
    const under = this.idOf(above)!;
    if (under === task.id) throw new Refused(say.waits_for_itself(`#${task.number}`), place);
    const moved = await moveAgentTask(tx, scope, by, { taskId: task.id, under });
    if (moved.ok) return;
    const name = this.nameOf(above);
    if (moved.why === "settled_above") throw new Refused(say.settled_above(name), place);
    if (moved.why === "circle") {
      throw new Refused(say.circle([`#${task.number}`, name]), place);
    }
    const mayChange = await asksFor(tx, scope, task, by.sessionId);
    const not = mayChange ? () => say.may_not_add(name) : say.may_not_change;
    throw await this.refusal(place, task, moved, not);
  }

  private async refusal(
    place: number,
    task: AgentTaskRow,
    answer: Extract<AgentTaskAnswer, { ok: false }>,
    not: (task: string) => string,
  ): Promise<Refused> {
    const name = `#${task.number}`;
    const now = (await read(this.tx, this.scope, task.id)) ?? task;
    const isMine = now.owner === this.by.sessionId;
    switch (answer.why) {
      case "unread_results":
        return new Refused(say.unread_results(name), place, answer.unread);
      case "no_task":
        return new Refused(say.no_task(name), place);
      case "not_allowed":
        return new Refused(not(name), place);
      case "not_yours":
        return new Refused(
          isMine ? say.not_yours_any_more(name) : say.not_yours(name, now.owner),
          place,
        );
      case "already_settled":
        return new Refused(say.already_settled(name, now.state), place);
      case "still_open":
        return new Refused(say.still_open(name), place);
      case "settled_above":
        return new Refused(say.settled_above(await this.aboveOf(now)), place);
      case "changed":
        return new Refused(isMine ? say.changed_own(name) : say.changed(name), place);
      case "still_waits": {
        const { names, more } = await this.waitsFor(now);
        return new Refused(say.still_waits(name, names, more), place);
      }
      case "answer_settles":
        return new Refused(say.answer_settles(name), place);
      case "private":
        return new Refused(say.private(name), place);
      case "circle":
        return new Refused(say.circle([name]), place);
    }
  }

  private async aboveOf(task: AgentTaskRow): Promise<string> {
    const above = task.above === null ? null : await read(this.tx, this.scope, task.above);
    return above && this.sees(above) ? `#${above.number}` : "The task it is part of";
  }

  /** The open tasks this one waits for. One the reader can't see is said to be there, without its number. */
  private async waitsFor(task: AgentTaskRow): Promise<{ names: string[]; more: number }> {
    const rows = await rawRows<{ id: string; total: number }>(
      this.tx,
      sql`select t.id, count(*) over ()::int as total from agent_tasks t
        where t.workspace_id = ${this.scope.workspaceId} and t.state = 'open' and (
          t.id in (select needs_task_id from agent_task_needs
            where workspace_id = ${this.scope.workspaceId} and task_id = ${task.id})
          or t.group_id in (select id from agent_task_groups
            where workspace_id = ${this.scope.workspaceId} and under_task_id = ${task.id}))
        order by t.number limit 10`,
    );
    const names = new Set<string>();
    for (const { id } of rows) {
      const other = (await read(this.tx, this.scope, id))!;
      names.add(this.sees(other) ? `#${other.number}` : "a task you can't open");
    }
    return { names: [...names], more: (rows[0]?.total ?? 0) - rows.length };
  }

  private async receiver(place: number, to: string): Promise<string> {
    if (to === "me") return this.by.sessionId;
    const id = to.toLowerCase();
    if (id === this.by.sessionId) return id;
    if (!UUID.test(id) || !this.mayMessage.has(id)) throw new Refused(say.no_chat(to), place);
    this.closed ??= new Set(
      (
        await rawRows<{ id: string }>(
          this.tx,
          sql`select id from sessions
            where workspace_id = ${this.scope.workspaceId} and ${anyOf(sql`id`, [...this.mayMessage], "uuid")}
              and (archived_at is not null or content_archive_state is not null
                or imported_archive_import_id is not null or status = 'cancelled')`,
        )
      ).map((row) => row.id),
    );
    if (this.closed.has(id)) throw new Refused(say.chat_closed(to), place);
    return id;
  }
  private closed: Set<string> | null = null;

  /** Null when it goes back to a person. */
  private async newOwner(place: number, task: AgentTaskRow, to: string): Promise<string | null> {
    if (to !== "back") return await this.receiver(place, to);
    if (task.asker === this.by.sessionId) {
      throw new Refused(say.nobody_to_give_back(`#${task.number}`), place);
    }
    return task.asker;
  }

  private async named(place: number, ref: string): Promise<Named> {
    const made = agentTaskNumber(ref) === null ? this.newKeys.get(ref) : undefined;
    if (made !== undefined) return this.made.get(made) ? this.madeNamed(made) : { place: made };
    const task = await this.visible(place, ref);
    return { id: task.id, name: `#${task.number}` };
  }

  private madeNamed(place: number): Named {
    const { id, number } = this.made.get(place)!;
    return { id, name: `#${number}` };
  }

  private idOf(named: Named): string | undefined {
    return "id" in named ? named.id : this.made.get(named.place)?.id;
  }

  private nameOf(named: Named): string {
    return "id" in named ? named.name : `#${this.made.get(named.place)!.number}`;
  }

  /** The number of a task, or its key if this call would have made it. */
  private asGiven(number: number): string {
    for (const [key, place] of this.newKeys) {
      if (this.made.get(place)?.number === number) return `"${key}"`;
    }
    return `#${number}`;
  }

  private readonly rows = new Map<string, string | null>();

  /** The task as it is now. One the caller can't see is refused like one that doesn't exist. */
  private async visible(place: number, ref: string): Promise<AgentTaskRow> {
    const number = agentTaskNumber(ref);
    const shown = number === null ? `with the key "${ref}"` : `#${number}`;
    let id = this.rows.get(ref);
    if (id === undefined) {
      const made = number === null ? this.newKeys.get(ref) : undefined;
      if (made !== undefined) id = this.made.get(made)?.id ?? null;
      else if (number === null) id = this.byKey.get(ref)?.id ?? null;
      else {
        const [row] = await rawRows<{ id: string }>(
          this.tx,
          sql`select id from agent_tasks
            where workspace_id = ${this.scope.workspaceId} and number = ${number}`,
        );
        id = row?.id ?? null;
      }
      this.rows.set(ref, id);
    }
    const task = id === null ? null : await read(this.tx, this.scope, id);
    if (!task || !this.sees(task)) throw new Refused(say.no_task(shown), place);
    return task;
  }

  /** Whoever can see the chat that asked or the one that owns it sees a task, and the person who asked. */
  private sees(task: AgentTaskRow): boolean {
    const { sessionId, subjectId } = this.by;
    if (task.owner === sessionId || task.asker === sessionId) return true;
    if (subjectId !== null && task.askedBy === subjectId) return true;
    const chats = [task.owner, task.asker].filter((id) => id !== null);
    if (chats.some((id) => this.mayRead.get(id))) return true;
    const unknown = chats.filter((id) => !this.mayRead.has(id));
    if (unknown.length > 0) throw new MustAsk(unknown);
    return false;
  }
}
