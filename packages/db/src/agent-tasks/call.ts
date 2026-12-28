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
import {
  AGENT_TASK_CALL_LIMIT,
  AGENT_TASK_FAULTS_SHOWN,
  agentTaskRefusals as say,
  agentTaskRefusalText,
} from "./call-text";
import { AGENT_TASK_CHAT_FACTS } from "./chat-facts";
import type { AgentTaskScope } from "./facts";
import { tellAgentTaskNews } from "./news";
import { AGENT_TASK_NEWS_ROOM, agentTaskNewsText } from "./news-text";
import {
  type AgentTaskReach,
  type CanTake,
  chatCanTake,
  agentTaskNumber,
  askingWhoMayRead,
  given,
  type MayRead,
  MustAsk,
  mayReadChat,
  seenAgentTasks,
} from "./reach";
import {
  type AgentTaskActor,
  type AgentTaskAnswer,
  agentTaskAssignmentKnownTo,
  agentTaskCircle,
  type AgentTaskRow,
  agentTasksAfter,
  asksFor,
  changeAgentTaskText,
  createAgentTasks,
  dropAgentTask,
  giveAgentTask,
  linkAgentTasks,
  lock,
  moveAgentTask,
  noteOnAgentTask,
  privateToOthers,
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

export type AgentTaskCall = AgentTaskScope & {
  actor: Extract<SessionCommandActor, { type: "agent_attempt" }>;
  /** The same for a repeated call, which then gets the same answer. */
  operationKey: string;
  items: AgentTaskItem[];
  reach: AgentTaskReach;
};

/** `text` is what the agent reads. */
export type AgentTaskCallAnswer = { ok: boolean; text: string };

export class Refused extends Error {
  constructor(
    readonly text: string,
    readonly item: number | null = null,
    readonly unread: Extract<AgentTaskAnswer, { why: "unread_results" }>["unread"] = [],
  ) {
    super(text);
  }
}

/** All that is wrong with a call. */
class RefusedCall extends Refused {
  constructor(readonly faults: readonly [Refused, ...Refused[]]) {
    super(faults[0].text);
  }
}

/** An item that builds on one with a fault. Whether it is right itself can't be known yet. */
class Follows extends Error {}

/** What was left empty wasn't given. A list of only that isn't the empty list. */
function cleaned(item: AgentTaskItem): AgentTaskItem {
  const needs = item.needs?.flatMap((ref) => given(ref) ?? []);
  return {
    task: given(item.task),
    key: given(item.key),
    title: given(item.title),
    text: given(item.text),
    to: given(item.to),
    under: given(item.under),
    needs: needs?.length === 0 && item.needs!.length > 0 ? undefined : needs,
    state: item.state,
    say: given(item.say),
  };
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function callAgentTasks(
  db: Database,
  call: AgentTaskCall,
): Promise<AgentTaskCallAnswer | "replaced"> {
  const input = { ...call, items: call.items.map(cleaned) };
  const receivers = [
    ...new Set(input.items.flatMap(({ to }) => (to && UUID.test(to) ? [to.toLowerCase()] : []))),
  ].filter((id) => id !== input.actor.sessionId);
  const { message, take } = input.reach;
  const none = new Set<string>();
  const [mayMessage, takers] =
    receivers.length > 0 && message
      ? await Promise.all([message(receivers), take(receivers)])
      : [message && none, none];
  return await askingWhoMayRead(
    input.reach,
    (mayRead, canTake) =>
      runIdempotentPersistenceTransaction({ stage: "agent_tasks.call", eventTypes: [] }, () =>
        // Without a person: rights are checked here, and a hidden task would not be counted.
        withWorkspaceRls(db, input.workspaceId, async (scoped) =>
          scoped.transaction((tx) =>
            answerOnce(tx as unknown as Database, input, receivers, mayMessage, mayRead, canTake),
          ),
        ),
      ),
    new Map(receivers.map((id) => [id, takers.has(id)])),
  );
}

async function answerOnce(
  tx: Database,
  input: AgentTaskCall,
  receivers: string[],
  mayMessage: ReadonlySet<string> | null,
  mayRead: MayRead,
  canTake: CanTake,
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
      new Call(inner as unknown as Database, scope, by, mayMessage, mayRead, canTake).make(items),
    );
    answer = { ok: true, text };
  } catch (error) {
    if (!(error instanceof RefusedCall)) throw error;
    const faults = error.faults.slice(0, AGENT_TASK_FAULTS_SHOWN);
    let text = agentTaskRefusalText(
      faults.map((fault) => ({
        text: fault.text,
        place: items.length > 1 && fault.item !== null ? fault.item + 1 : null,
      })),
      error.faults.length - faults.length,
    );
    const unread = faults.flatMap((fault) => fault.unread);
    if (unread.length > 0) {
      const news = { assignments: [], groups: unread };
      const words = await agentTaskNewsText(
        tx,
        scope,
        { chat: sessionId, person, facts: AGENT_TASK_CHAT_FACTS },
        news,
        AGENT_TASK_NEWS_ROOM,
      );
      if (!words)
        throw new Error("Unread results of an agent task have no words", { cause: error });
      // Said by this answer, though the call itself was taken back.
      await tellAgentTaskNews(tx, scope, { sessionId, turnId }, words.news, new Date());
      text = `${text}\n\n${words.text}`;
    }
    answer = { ok: false, text };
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

type NotAllowed = (task: string, asker: string | null) => string;

/** A new task as a refusal names it: its number is gone with the call. */
const newName = ({ key, title }: { key?: string | undefined; title: string }) =>
  `"${key ?? title.trim()}"`;

/** The items of one call, made in its transaction. */
export class Call {
  /** By number, and by key for those of this chat. */
  private readonly byKey = new Map<string, { id: string; number: number; state: string }>();
  private readonly newKeys = new Map<string, number>();
  private readonly made = new Map<number, { id: string; number: number }>();
  /** What a refusal calls the tasks this call made, which are gone with it, by number. */
  private readonly madeNames = new Map<number, string>();
  private readonly faults: Refused[] = [];
  /** Chats that items name whose access isn't known. All are asked about at once. */
  private readonly unasked: MustAsk[] = [];
  /** The tasks that items with a fault would have changed. */
  private readonly unsure = new Set<string>();
  /** Looked up once, since many items may need the same. */
  private readonly known = new Map<string, Named>();

  constructor(
    private readonly tx: Database,
    private readonly scope: AgentTaskScope,
    private readonly by: AgentTaskActor & { sessionId: string; turnId: string },
    /** Null when it may message no other chat. */
    private readonly mayMessage: ReadonlySet<string> | null,
    private readonly mayRead: MayRead,
    private readonly canTake: CanTake,
  ) {}

  async make(items: readonly AgentTaskItem[]): Promise<string> {
    const { tx, scope, by } = this;
    await lock(tx, scope, [by.sessionId]);
    const [workspace] = await rawRows<{ on: boolean }>(
      tx,
      sql`select coalesce(settings -> 'agentTasksEnabled' = 'true'::jsonb, false) as "on"
        from workspaces where id = ${scope.workspaceId}`,
    );
    if (!workspace?.on) throw new RefusedCall([new Refused(say.off())]);
    if (items.filter((item) => item.task !== undefined).length > AGENT_TASK_CALL_LIMIT) {
      throw new RefusedCall([new Refused(say.too_many())]);
    }
    await this.readKeys(items);

    const lines: string[] = [];
    const creations: Creation[] = [];
    for (const [place, item] of items.entries()) {
      if (item.task !== undefined || this.faults.some((fault) => fault.item === place)) continue;
      const same = item.key === undefined ? undefined : this.byKey.get(item.key);
      if (same) {
        lines.push(
          `You already have "${item.key}" as #${same.number} (${same.state}), and nothing in it was changed. To change it, give its number in task.`,
        );
        continue;
      }
      await this.trying(async () => {
        creations.push(await this.plan(place, item));
      });
    }
    // Without all of them, what the others are part of or need may be missing.
    if (this.right()) {
      const mine = await this.openTasksOfMine();
      if (mine.length === 1) await this.placeUnder(mine[0]!, creations);
      lines.unshift(...(await this.create(creations)));
      if (mine.length > 1 && creations.some(({ under }) => under === null)) {
        const some = mine.slice(0, 5).map(({ number }) => `#${number}`);
        const more = mine.length > some.length ? " and others" : "";
        lines.push(
          `You own several tasks (${some.join(", ")}${more}), so tasks without under are part of none. To place one, set under on it.`,
        );
      }
    }

    const waits: string[] = creations.flatMap(({ place, needs }) =>
      needs.length > 0 && this.made.has(place) ? [this.made.get(place)!.id] : [],
    );
    const changed: string[] = [];
    for (const [place, item] of items.entries()) {
      if (item.task === undefined) continue;
      let task: AgentTaskRow | null = null;
      const right = await this.trying(async () => {
        task = await this.visible(place, item.task!);
        await this.change(place, item, task);
        if (item.needs !== undefined) waits.push(task.id);
        if (!changed.includes(`#${task.number}`)) changed.push(`#${task.number}`);
      });
      if (!right && task) this.unsure.add((task as AgentTaskRow).id);
    }
    if (changed.length > 0) lines.push(`Changed ${changed.join(", ")}.`);
    if (this.unasked.length > 0) {
      throw new MustAsk({
        read: this.unasked.flatMap(({ chats }) => chats.read ?? []),
        take: this.unasked.flatMap(({ chats }) => chats.take ?? []),
      });
    }
    if (this.right()) {
      const circle = await agentTaskCircle(tx, scope, waits);
      if (circle) {
        const names = await this.namesOf(circle.slice(0, 10));
        this.faults.push(new Refused(say.circle(names, Math.max(circle.length - 10, 0))));
      }
    }
    const [first, ...others] = this.faults.sort(
      (one, other) => (one.item ?? items.length) - (other.item ?? items.length),
    );
    if (first) throw new RefusedCall([first, ...others]);
    return lines.join("\n");
  }

  private right(): boolean {
    return this.faults.length + this.unasked.length === 0;
  }

  /** Notes what is wrong with an item, or not known yet, and goes on with the next. */
  private async trying(act: () => Promise<void>): Promise<boolean> {
    try {
      await act();
      return true;
    } catch (error) {
      if (error instanceof Refused) this.faults.push(error);
      else if (error instanceof MustAsk) this.unasked.push(error);
      else if (!(error instanceof Follows)) throw error;
      return false;
    }
  }

  /**
   * New tasks that say nothing else become part of the chat's only open task,
   * except those that wait for it: they can only come after it.
   */
  private async placeUnder(
    mine: { id: string; number: number },
    creations: readonly Creation[],
  ): Promise<void> {
    const loose = creations.filter(({ under }) => under === null);
    if (loose.length === 0) return;
    const refOf = (named: Named) => ("id" in named ? named.id : named.place);
    /** What can only end after it because of this call. A new task is its place. */
    const after = new Map<string | number, (string | number)[]>();
    const ends = (last: string | number, first: string | number) =>
      after.set(first, [...(after.get(first) ?? []), last]);
    for (const { place, under, needs } of creations) {
      for (const other of needs) ends(place, refOf(other));
      if (under) ends(refOf(under), place);
    }
    const waits = new Set<string | number>();
    let next: (string | number)[] = after.size > 0 ? [mine.id] : [];
    while (next.length > 0) {
      const ids = next.filter((ref) => typeof ref === "string");
      if (ids.length > 0) next.push(...(await agentTasksAfter(this.tx, this.scope, ids)));
      const found = [...new Set(next)].filter((ref) => !waits.has(ref));
      for (const ref of found) waits.add(ref);
      next = found.flatMap((ref) => after.get(ref) ?? []).filter((ref) => !waits.has(ref));
    }
    for (const creation of loose) {
      if (!waits.has(creation.place)) creation.under = { id: mine.id, name: `#${mine.number}` };
    }
  }

  /** One task the chat names, if it may see it, to give it on afterwards. */
  async find(ref: string): Promise<{ number: number; title: string }> {
    await this.readKeys([{ task: ref }]);
    const task = await this.visible(0, ref);
    const { id, number } = task;
    // A refusal to give it on names them, and by then nobody can be asked.
    this.shownChat(task.owner);
    await this.nearestAsker(task);
    const [row] = await rawRows<{ title: string }>(
      this.tx,
      sql`select title from agent_tasks
        where workspace_id = ${this.scope.workspaceId} and id = ${id}`,
    );
    return { number, title: row!.title };
  }

  private async readKeys(items: readonly AgentTaskItem[]): Promise<void> {
    const keys = items.flatMap(({ task, key, under, needs }) =>
      [task, key, under, ...(needs ?? [])].filter(
        (ref): ref is string => ref !== undefined && agentTaskNumber(ref) === null,
      ),
    );
    const rows =
      keys.length === 0
        ? []
        : await rawRows<{ key: string; id: string; number: number; state: string }>(
            this.tx,
            sql`select key, id, number, state from agent_tasks
              where workspace_id = ${this.scope.workspaceId}
                and key_session_id = ${this.by.sessionId}
                and ${anyOf(sql`key`, [...new Set(keys)], "text")}`,
          );
    for (const { key, ...task } of rows) this.byKey.set(key, task);
    for (const [place, { task, key }] of items.entries()) {
      if (task !== undefined || key === undefined || this.byKey.has(key)) continue;
      if (agentTaskNumber(key) !== null) this.faults.push(new Refused(say.number_key(), place));
      else if (this.newKeys.has(key)) this.faults.push(new Refused(say.same_key(key), place));
      else this.newKeys.set(key, place);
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
    const owner = await this.receiver(place, to, null);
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
    const failed = new Set<number>();
    while (left.length > 0) {
      const groups = new Map<string | null, Creation[]>();
      const later: Creation[] = [];
      for (const creation of left) {
        const { under } = creation;
        if (under && "place" in under && failed.has(under.place)) {
          failed.add(creation.place);
          continue;
        }
        const above = under && this.idOf(under);
        if (above === undefined) later.push(creation);
        else groups.set(above, [...(groups.get(above) ?? []), creation]);
      }
      if (groups.size === 0 && later.length === left.length) {
        this.faults.push(new Refused(say.circle(this.circleAbove(later))));
        return [];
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
          for (const { place, item, owner } of group) {
            failed.add(place);
            const isPrivate =
              created.why === "private" && (await privateToOthers(tx, scope, by, [owner]));
            if (created.why === "private" && !isPrivate) continue;
            const why = {
              no_task: () => say.no_task(name),
              not_allowed: () => say.may_not_add(name),
              settled_above: () => say.settled_above(name),
              private: () => say.private(newName(item)),
            }[created.why]();
            this.faults.push(new Refused(why, place));
          }
          continue;
        }
        for (const [index, { place, item }] of group.entries()) {
          const task = created.tasks[index]!;
          this.made.set(place, task);
          this.madeNames.set(task.number, newName(item));
        }
        const numbers = created.tasks.map(({ number }) => number);
        const which =
          numbers.length === 1
            ? `#${numbers[0]}`
            : `#${numbers[0]} to #${numbers.at(-1)}, in the order given`;
        lines.push(
          `Created ${which}${first!.under ? `, under ${this.numberOf(first!.under)}` : ""}.`,
        );
      }
      left = later;
    }
    if (this.faults.length > 0) return lines;
    const links = creations.flatMap(({ place, needs }) =>
      needs.map((other) => ({ task: this.made.get(place)!.id, needs: this.idOf(other)! })),
    );
    if (links.length > 0) await linkAgentTasks(tx, scope, links);
    return lines;
  }

  /** New tasks that are each part of the next, and the last of the first. */
  private circleAbove(creations: readonly Creation[]): string[] {
    const by = new Map(creations.map((creation) => [creation.place, creation]));
    const way: number[] = [];
    let at = creations[0]!.place;
    while (!way.includes(at)) {
      way.push(at);
      at = (by.get(at)!.under as { place: number }).place;
    }
    return way.slice(way.indexOf(at)).map((place) => newName(by.get(place)!.item));
  }

  private async change(place: number, item: AgentTaskItem, task: AgentTaskRow): Promise<void> {
    const { tx, scope, by } = this;
    const refuse = (text: string) => new Refused(text, place);
    const name = this.asGiven(task.number);
    const did = async (made: Promise<AgentTaskAnswer>, not: NotAllowed) => {
      const answer = await made;
      if (!answer.ok) throw await this.refusal(place, item, task, answer, not);
    };
    const { title, text: body, state } = item;
    const words = item.say;
    const others = [title, body, item.to, item.under, item.needs].some((it) => it !== undefined);
    if (item.key !== undefined && this.byKey.get(item.key)?.id !== task.id) {
      throw refuse(say.keep_key());
    }
    // To the owner that is a note. Whoever asked expects the owner to hear of it.
    const isNote = state === "open" && task.state === "open" && task.owner === by.sessionId;
    if (!others && (state === undefined || isNote) && words === undefined) {
      throw refuse(say.nothing(name));
    }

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
      return;
    }

    const opens = state === "open" && !isNote && (task.state !== "open" || !others);
    if (opens) {
      if (words === undefined && task.state !== "open") throw refuse(say.no_missing(name));
      const reopened = reopenAgentTask(tx, scope, facts, by, { taskId, say: words ?? "" });
      await did(reopened, say.may_not_change);
    }
    if (title !== undefined || body !== undefined) {
      const change = { taskId, title: title?.trim(), body };
      await did(changeAgentTaskText(tx, scope, facts, by, change), say.may_not_change);
    }
    if (item.needs !== undefined) {
      const needs: string[] = [];
      for (const ref of item.needs) needs.push(await this.idNow(place, ref));
      if (needs.includes(taskId)) throw refuse(say.waits_for_itself(name));
      const all = [...new Set(needs)];
      await did(setAgentTaskNeeds(tx, scope, by, { taskId, needs: all }), say.may_not_change);
    }
    if (item.under !== undefined) await this.move(place, item, task, item.under);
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
  }

  private async move(
    place: number,
    item: AgentTaskItem,
    task: AgentTaskRow,
    ref: string,
  ): Promise<void> {
    const { tx, scope, by } = this;
    const under = await this.idNow(place, ref);
    const mine = this.asGiven(task.number);
    if (under === task.id) throw new Refused(say.waits_for_itself(mine), place);
    const moved = await moveAgentTask(tx, scope, by, { taskId: task.id, under });
    if (moved.ok) return;
    const name = this.nameOf(await this.named(place, ref));
    if (moved.why === "settled_above") throw new Refused(say.settled_above(name), place);
    if (moved.why === "circle") {
      throw new Refused(say.circle([mine, name]), place);
    }
    const mayChange = await asksFor(tx, scope, task, by.sessionId);
    const not = mayChange ? () => say.may_not_add(name) : say.may_not_change;
    throw await this.refusal(place, item, task, moved, not);
  }

  private async refusal(
    place: number,
    item: AgentTaskItem,
    task: AgentTaskRow,
    answer: Extract<AgentTaskAnswer, { ok: false }>,
    not: NotAllowed,
  ): Promise<Refused> {
    const name = this.asGiven(task.number);
    const now = (await read(this.tx, this.scope, task.id)) ?? task;
    const isMine = now.owner === this.by.sessionId;
    switch (answer.why) {
      case "unread_results":
        return new Refused(say.unread_results(name), place, answer.unread);
      case "no_task":
        return new Refused(say.no_task(name), place);
      case "not_allowed":
        return new Refused(not(name, await this.nearestAsker(now)), place);
      case "not_yours":
        return new Refused(
          isMine ? say.not_yours_any_more(name) : say.not_yours(name, this.shownChat(now.owner)),
          place,
        );
      case "already_settled":
        return new Refused(say.already_settled(name, now.state), place);
      case "still_open":
        return new Refused(say.still_open(name), place);
      case "settled_above":
        return new Refused(say.settled_above(await this.aboveOf(now)), place);
      case "changed":
        return new Refused(
          item.state === "done" || (isMine && item.state === "dropped")
            ? say.changed_own(name)
            : say.changed(name),
          place,
        );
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
    return above && this.sees(above) ? this.asGiven(above.number) : "The task it is part of";
  }

  private shownChat(chat: string | null): string | null {
    return chat !== null && mayReadChat(this.mayRead, chat) ? chat : null;
  }

  /** The chat to tell that something should change: who asked for the task, or for what it is part of. */
  private async nearestAsker(task: AgentTaskRow): Promise<string | null> {
    let at: AgentTaskRow | null = task;
    while (at && at.asker === null && at.above !== null) {
      at = await read(this.tx, this.scope, at.above);
    }
    return this.shownChat(at?.asker ?? null);
  }

  /** Names of tasks for a refusal. One the reader can't see is said to be there, without its number. */
  private async namesOf(ids: readonly string[]): Promise<string[]> {
    const tasks: AgentTaskRow[] = [];
    for (const id of ids) tasks.push((await read(this.tx, this.scope, id))!);
    const seen = new Set(seenAgentTasks(this.by, this.mayRead, tasks));
    const names = tasks.map((task) =>
      seen.has(task) ? this.asGiven(task.number) : "a task you can't open",
    );
    return [...new Set(names)];
  }

  /** The open tasks this one waits for. */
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
    const names = await this.namesOf(rows.map((row) => row.id));
    return { names, more: (rows[0]?.total ?? 0) - rows.length };
  }

  /** `task` is the one that is given, if it exists. */
  private async receiver(place: number, to: string, task: string | null): Promise<string> {
    if (to === "me") return this.by.sessionId;
    const id = to.toLowerCase();
    if (id === this.by.sessionId) return id;
    if (this.mayMessage === null) {
      throw new Refused(task === null ? say.only_own() : say.only_back(task), place);
    }
    if (!UUID.test(id) || !this.mayMessage.has(id)) throw new Refused(say.no_chat(to), place);
    await this.mustTake(place, id);
    return id;
  }

  private readonly closed = new Map<string, boolean>();

  /** It is there to work on a task, and has the tools for it. */
  private async mustTake(place: number, chat: string): Promise<void> {
    let closed = this.closed.get(chat);
    if (closed === undefined) {
      const rows = await rawRows<{ id: string }>(
        this.tx,
        sql`select id from sessions
          where workspace_id = ${this.scope.workspaceId} and id = ${chat}
            and (archived_at is not null or content_archive_state is not null
              or imported_archive_import_id is not null or status = 'cancelled')`,
      );
      closed = rows.length > 0;
      this.closed.set(chat, closed);
    }
    if (closed) throw new Refused(say.chat_closed(chat), place);
    if (!chatCanTake(this.canTake, chat)) throw new Refused(say.no_tasks(chat), place);
  }

  /** Null when it goes back to a person. */
  private async newOwner(place: number, task: AgentTaskRow, to: string): Promise<string | null> {
    if (to !== "back") return await this.receiver(place, to, this.asGiven(task.number));
    if (task.asker === this.by.sessionId) {
      throw new Refused(say.nobody_to_give_back(this.asGiven(task.number)), place);
    }
    if (task.asker !== null) await this.mustTake(place, task.asker);
    return task.asker;
  }

  private async named(place: number, ref: string): Promise<Named> {
    let named = this.known.get(ref);
    if (named === undefined) {
      const isNew = agentTaskNumber(ref) === null ? this.newKeys.get(ref) : undefined;
      if (isNew === undefined) {
        const task = await this.visible(place, ref);
        named = { id: task.id, name: `#${task.number}` };
      } else named = { place: isNew };
      this.known.set(ref, named);
    }
    if ("id" in named && this.unsure.has(named.id)) throw new Follows();
    return named;
  }

  /** The same once the new ones are made. */
  private async idNow(place: number, ref: string): Promise<string> {
    const id = this.idOf(await this.named(place, ref));
    if (id === undefined) throw new Follows();
    return id;
  }

  private idOf(named: Named): string | undefined {
    return "id" in named ? named.id : this.made.get(named.place)?.id;
  }

  private numberOf(named: Named): string {
    return "id" in named ? named.name : `#${this.made.get(named.place)!.number}`;
  }

  /** As a refusal says it. */
  private nameOf(named: Named): string {
    return "id" in named ? named.name : this.asGiven(this.made.get(named.place)!.number);
  }

  private asGiven(number: number): string {
    return this.madeNames.get(number) ?? `#${number}`;
  }

  private readonly rows = new Map<string, string | null>();

  /** The task as it is now. One the caller can't see is refused like one that doesn't exist. */
  private async visible(place: number, ref: string): Promise<AgentTaskRow> {
    const number = agentTaskNumber(ref);
    const shown = number === null ? `with the key "${ref}"` : `#${number}`;
    let id = this.rows.get(ref);
    if (id === undefined) {
      const made = number === null ? this.newKeys.get(ref) : undefined;
      if (made !== undefined) {
        id = this.made.get(made)?.id;
        if (id === undefined) throw new Follows();
      } else if (number === null) id = this.byKey.get(ref)?.id ?? null;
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
    if (id !== null && this.unsure.has(id)) throw new Follows();
    const task = id === null ? null : await read(this.tx, this.scope, id);
    if (!task || !this.sees(task)) throw new Refused(say.no_task(shown), place);
    return task;
  }

  private sees(task: AgentTaskRow): boolean {
    return seenAgentTasks(this.by, this.mayRead, [task]).length > 0;
  }
}
