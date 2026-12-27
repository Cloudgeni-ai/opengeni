import { type SQL, sql } from "drizzle-orm";
import type { Database } from "../database";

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
   *   null while it runs or chose to wait
   * - `turn_id`: its running turn
   * - `wait_turn_id`: the turn in which it chose to wait, while it still does
   */
  chats: SQL;
  /** `id` and `ended`: null while it runs, or `done`, `waited`, `cut_off`. */
  turns: SQL;
};

/** Runs on the caller's transaction, which sees every row of the workspace. */
export type AgentTaskTx = Pick<Database, "execute" | "insert">;

/** The names in rules.ts, built by the database from a row `t`. */
export const resultNameSql = sql`t.state || '.' || t.settled_revision`;
export const assignmentNameSql = sql`concat_ws('.', t.owner_epoch, t.text_revision, t.settled_revision, t.needs_revision)`;

/** A row `told` of a turn that was cut off counts as if it had never been told. */
export function toldCounts(facts: AgentTaskChatFacts): SQL {
  return sql`not exists (
    select 1 from ${facts.turns} heard_in
    where heard_in.id = told.turn_id and heard_in.ended = 'cut_off')`;
}

/** Row `t` can be worked on: open, and nothing it waits for is. */
export const readySql = sql`t.state = 'open' and t.open_needs = 0 and t.open_under = 0`;
