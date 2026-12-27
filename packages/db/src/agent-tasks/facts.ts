import { type SQL, sql } from "drizzle-orm";
import { type Database, rawRows } from "../database";

export type AgentTaskScope = { accountId: string; workspaceId: string };

/**
 * What the rules need to know of chats and their turns, as two relations the
 * queries join. They are read where the chats keep them, never copied.
 */
export type AgentTaskChatFacts = {
  /**
   * `workspace_id`, `id`, and
   * - `stopped`: names the event that stopped it, or null
   * - `gave_up`: names the time it left a task it could work on, or null; also
   *   null while it runs, chose to wait or asked a person
   * - `turn_id`: its running turn
   * - `wait_turn_ids`: the turns in which it chose to wait or asked a person,
   *   while it still waits for that
   */
  chats: SQL;
  /** `id` and `ended`: null while it runs, or `done`, `waited`, `cut_off`. */
  turns: SQL;
};

/** Runs on the caller's transaction, which sees every row of the workspace. */
export type AgentTaskTx = Pick<Database, "execute" | "insert">;

export type AgentTaskChat = {
  id: string;
  stopped: string | null;
  gave_up: string | null;
  turn_id: string | null;
  wait_turn_ids: string[];
};

/**
 * The facts of these chats. Working out why a chat stands still takes several
 * reads, so each is looked up by its id, whatever PostgreSQL thinks of it.
 */
export async function readChats(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  ids: readonly string[],
): Promise<AgentTaskChat[]> {
  return await rawRows<AgentTaskChat>(
    tx,
    sql`select chat.id, chat.stopped, chat.gave_up, chat.turn_id,
        to_json(chat.wait_turn_ids) as wait_turn_ids
      from ${idList(ids)} asked (id) cross join lateral (select * from ${facts.chats} one
        where one.workspace_id = ${scope.workspaceId} and one.id = asked.id offset 0) chat`,
  );
}

/** These ids as rows to join, in one parameter. */
export const idList = (ids: readonly string[]): SQL => sql`unnest(${`{${ids.join(",")}}`}::uuid[])`;

/** The names in rules.ts, built by the database from a row `t`. */
export const resultNameSql = sql`t.state || '.' || t.settled_revision`;
export const readNameSql = sql`concat_ws('.', t.text_revision, t.settled_revision, t.needs_revision)`;
export const assignmentNameSql = sql`concat_ws('.', t.owner_epoch, ${readNameSql})`;

/**
 * A row `told` of a turn that was cut off counts as if it had never been told.
 * One of a deleted chat, whose turns are gone, counts: the others were removed
 * with the chat.
 */
export function toldCounts(facts: AgentTaskChatFacts): SQL {
  return sql`not exists (
    select 1 from ${facts.turns} heard_in
    where heard_in.id = told.turn_id and heard_in.ended = 'cut_off')`;
}

/**
 * The owner of row `t` has been told of it as it is now. `is not distinct from`
 * keeps PostgreSQL to the task's index: the chat's holds all it was ever told.
 */
export function ownerHeard(facts: AgentTaskChatFacts): SQL {
  return sql`(t.owner_session_id is not null and exists (
    select 1 from agent_task_told told
    where told.workspace_id = t.workspace_id and told.task_id = t.id
      and told.session_id is not distinct from t.owner_session_id and told.kind = 'assignment'
      and told.name = ${assignmentNameSql} and ${toldCounts(facts)}))`;
}

/** Row `t` can be worked on: open, and nothing it waits for is. */
export const readySql = sql`t.state = 'open' and t.open_needs = 0 and t.open_under = 0`;
